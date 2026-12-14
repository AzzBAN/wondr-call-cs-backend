// SFU entry: mediasoup workers + control API (PRD §9.2). Run with `bun run start:sfu`.
import { resolve } from "node:path";
import { createSfuApp } from "./app";
import { loadSfuConfig } from "./config";
import { createMediaServer, type MediaServer } from "./media";
import { createRecordingOutbox, type RecordingOutbox } from "./recording/delivery";
import { checkFfmpeg, mergeRecording } from "./recording/merge";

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

// Without ffmpeg there is no merge: recording is off, live calls keep working.
const ffmpeg = rec.enabled ? await checkFfmpeg(rec.ffmpegPath) : false;
if (rec.enabled && !ffmpeg) console.warn(`[sfu] ffmpeg not found (SFU_FFMPEG_PATH); call recording is disabled`);
const recordingOn = rec.enabled && ffmpeg && rec.webhookKey !== null;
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
if (recordingOn) {
  outbox = createRecordingOutbox({
    root: recordingRoot,
    backendUrl: rec.backendUrl,
    webhookKey: rec.webhookKey!,
    orphanMs: rec.orphanMs,
    roomStatus: (callUuid) => media.recordingRoomStatus(callUuid),
    merge: (manifest) =>
      mergeRecording(manifest, {
        root: recordingRoot,
        ffmpegPath: rec.ffmpegPath,
        maxDurationMs,
        log: { warn: (m) => console.warn(`[sfu] ${m}`) },
      }),
    log: {
      info: (m) => console.info(`[sfu] ${m}`),
      warn: (m) => console.warn(`[sfu] ${m}`),
      error: (m) => console.error(`[sfu] ${m}`),
    },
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
  recordingHealth: () => ({ enabled: rec.enabled, ffmpeg, pendingDeliveries: outbox?.pending() ?? 0 }),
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
  // Stopped recordings are persisted as MERGING; the next start merges and delivers them.
  await media.close();
  outbox?.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
