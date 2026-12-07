// SFU entry: mediasoup workers + control API (PRD §9.2). Run with `bun run start:sfu`.
import { createSfuApp } from "./app";
import { loadSfuConfig } from "./config";
import { createMediaServer } from "./media";

process.on("uncaughtException", (err) => {
  console.error("[sfu] Uncaught exception:", err);
  process.exit(1);
});

// A stray rejection must not drop every live call.
process.on("unhandledRejection", (reason) => {
  console.error("[sfu] Unhandled rejection:", reason);
});

const config = loadSfuConfig();
const media = createMediaServer({ rtcPort: config.rtcPort, workers: config.workers, announcedIp: config.announcedIp, listenIp: config.listenIp });

try {
  await media.start();
} catch (err) {
  console.error("[sfu] Cannot start the media workers:", err);
  process.exit(1);
}

const app = createSfuApp({ media, apiKey: config.apiKey });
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
  await media.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
