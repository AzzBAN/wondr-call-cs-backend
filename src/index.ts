// Server entry (Frameworks & Drivers): config, logger, Oracle pool, listen, shutdown.
import { createApp } from "./app";
import { config } from "./config";
import { closePool, initPool } from "./database";
import { routes } from "./routes";
import { logger, setupLogger } from "./shared/logger";

setupLogger(config.logLevel);

// A crash leaves the process in an unknown state: log it and exit so it can be restarted.
process.on("uncaughtException", (err) => {
  logger.error("Uncaught exception", err);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled rejection", reason);
  process.exit(1);
});

try {
  await initPool(config.db);
  logger.info(`Oracle pool ready (${config.db.user}@${config.db.connectString})`);
} catch (err) {
  logger.error(`Cannot connect to Oracle as ${config.db.user}@${config.db.connectString}`, err);
  process.exit(1);
}

const app = createApp({ corsOrigins: config.corsOrigins, nodeEnv: config.nodeEnv, routes });
const server = app.listen(config.port, () => {
  logger.info(`Listening on http://localhost:${config.port} (${config.nodeEnv})`);
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, shutting down`);

  server.close();
  try {
    await closePool();
  } catch (err) {
    logger.error("Error closing Oracle pool", err);
  }
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
