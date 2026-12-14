// SFU entry: mediasoup workers + control API (PRD §9.2). Run with `bun run start:sfu`.
import { resolve } from "node:path";
import { createSfuApp } from "./app";
import { loadSfuConfig } from "./config";
import { createMediaServer, type MediaServer } from "./media";
import { createRecordingOutbox, type RecordingOutbox } from "./recording/delivery";
import { ensureRecordingDir } from "./recording/manifest";
import { checkFfmpeg, mergeRecording } from "./recording/merge";
import { recordingMode } from "./recording/mode";

process.on("uncaughtException", (err) => {
  console.error("[sfu] Uncaught exception:", err);
  process.exit(1);
});

// A stray rejection must not drop every live call.
process.on("unhandledRejection", (reason) => {
  console.error("[sfu] Unhandled rejection:", reason);
});

const config = loadSfuConfig();
const rec = config.recording;
const log = {
  info: (m: string) => console.info(`[sfu] ${m}`),
  warn: (m: string) => console.warn(`[sfu] ${m}`),
  error: (m: string) => console.error(`[sfu] ${m}`),
};

// Recording is armed only with a webhook key and ffmpeg; otherwise it is off and live calls keep working.
const ffmpeg = rec.webhookKey !== null ? await checkFfmpeg(rec.ffmpegPath) : false;
const mode = recordingMode(rec, ffmpeg);
for (const warning of mode.warnings) log.warn(warning);
const recordingOn = mode.armed;
const recordingRoot = resolve(rec.dir);
const maxDurationMs = rec.maxSec * 1000;

let outbox: RecordingOutbox | null = null;
const media: MediaServer = createMediaServer({
  rtcPort: config.rtcPort,
  workers: config.workers,
  announcedIp: config.announcedIp,
  listenIp: config.listenIp,
  recording: recordingOn
    ? { root: recordingRoot, maxDurationMs, onStopped: (callUuid) => outbox?.submit(callUuid) }
    : undefined,
});
// The outbox runs whenever it can reach the backend, so recordings left on disk are still delivered
// (or wait for ffmpeg to merge them) even while new recordings are off.
if (mode.outbox && rec.webhookKey !== null) {
  await ensureRecordingDir(recordingRoot);
  outbox = createRecordingOutbox({
    root: recordingRoot,
    backendUrl: rec.backendUrl,
    webhookKey: rec.webhookKey,
    orphanMs: rec.orphanMs,
    roomStatus: (callUuid) => media.recordingRoomStatus(callUuid),
    merge: mode.merge
      ? (manifest) => mergeRecording(manifest, { root: recordingRoot, ffmpegPath: rec.ffmpegPath, maxDurationMs, channels: rec.channels, log })
      : null,
    log,
  });
}

try {
  await media.start();
} catch (err) {
  console.error("[sfu] Cannot start the media workers:", err);
  process.exit(1);
}

// Recordings left by an earlier process: merge, deliver, or wait for their room to be re-armed.
await outbox?.resume();

const app = createSfuApp({
  media,
  apiKey: config.apiKey,
  recordingHealth: () => ({ enabled: recordingOn, ffmpeg, pendingDeliveries: outbox?.pending() ?? 0 }),
});
const server = app.listen(config.port, config.host, () => {
  console.info(
    `[sfu] Control API on http://${config.host}:${config.port} (${config.nodeEnv}); ${config.workers} worker(s), RTC ${config.announcedIp}:${config.rtcPort}-${config.rtcPort + config.workers - 1} udp+tcp`,
  );
});
server.on("error", (err) => {
  console.error("[sfu] Cannot listen:", err);
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`[sfu] ${signal} received, shutting down`);
  server.close();
  // Outbox first: recordings stopped by media.close() are persisted as MERGING and resume on the next start.
  outbox?.close();
  await media.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
