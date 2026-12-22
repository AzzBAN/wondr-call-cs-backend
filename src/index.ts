// Server entry (Frameworks & Drivers): config, logger, Oracle pool, schema check, HTTP + Socket.IO, sweep, shutdown.
import { createApp } from "./app";
import { config } from "./config";
import { closePool, initPool } from "./database";
import { recordingStorage } from "./gateways/recording-storage";
import { routes } from "./routes";
import { assertSchemaCurrent } from "./schema-version";
import { logger, setupLogger } from "./shared/logger";
import { runSweep } from "./shared/sweep";
import { attachSignaling } from "./signaling";
import {
  agentPresence,
  appEvents,
  authUseCases,
  callUseCases,
  consentUseCases,
  dashboardUseCases,
  realtimeUseCases,
  recordingUseCases,
  staffUseCases,
  ticketUseCases,
  tokenService,
} from "./use-cases";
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
  await assertSchemaCurrent();
} catch (err) {
  logger.error(`Startup failed against Oracle (${config.db.user}@${config.db.connectString})`, err);
  await closePool().catch(() => undefined);
  process.exit(1);
}

if (config.recording.enabled) {
  try {
    await recordingStorage.ping();
    logger.info(`Recording storage ready (bucket ${config.recording.storage.bucket})`);
  } catch (err) {
    logger.error(`Startup failed: recording storage unreachable at ${config.recording.storage.endpoint}`, err);
    await closePool().catch(() => undefined);
    process.exit(1);
  }
}

const app = createApp({
  corsOrigins: config.corsOrigins,
  nodeEnv: config.nodeEnv,
  trustProxyHops: config.trustProxyHops,
  routes,
});
const server = app.listen(config.port, () => {
  logger.info(`Listening on http://localhost:${config.port} (${config.nodeEnv})`);
});

const signaling = attachSignaling(server, {
  corsOrigins: config.corsOrigins,
  trustProxyHops: config.trustProxyHops,
  handshakeRateLimit: {
    limit: config.rateLimits.signalingHandshakePerIp,
    windowMs: config.rateLimits.windowMs,
  },
  reconnectGraceMs: config.calls.reconnectGraceMs,
  agentOfflineGraceMs: config.agents.offlineGraceMs,
  tokens: tokenService,
  authUseCases,
  callUseCases,
  realtimeUseCases,
  consentUseCases,
  staffUseCases,
  agentPresence,
  appEvents,
});

// Arm reconnect grace timers for ONGOING calls whose audio was connected before a restart.
void signaling.recoverOngoingCalls().catch((err) => logger.error("Recovering ongoing calls failed", err));

const MAX_SWEEP_DISPATCHES = 20;
const MAX_SWEEP_PURGES = 20;
let shuttingDown = false;
let sweepRunning = false;

// Order matters: ring timeouts put calls back in the queue and free agents, wrap-ups end, calls that waited
// too long are missed, expired waiting tickets close, and only then are the calls that are left handed to free agents.
const sweepSteps = [
  { name: "ring timeouts", run: () => callUseCases.timeOutRingingCalls() },
  { name: "wrap-ups", run: () => staffUseCases.finishWrapUps() },
  { name: "missed calls", run: () => callUseCases.markMissedCalls() },
  { name: "hold reminders", run: () => callUseCases.remindHeldCalls() },
  { name: "waiting tickets", run: () => ticketUseCases.expireWaitingTickets() },

  { name: "caller locations", run: () => callUseCases.clearFinishedLocations() },
  {
    name: "dispatch",
    run: async () => {
      for (let i = 0; i < MAX_SWEEP_DISPATCHES; i++) {
        if ((await callUseCases.dispatchNextCall()) === null) break;
      }
    },
  },
];

// Recording housekeeping runs on its own timer and single-flight flag: a slow SFU or S3 (each call bounded by
// SFU_TIMEOUT_MS / S3_TIMEOUT_MS) must never delay ring timeouts, missed calls or dispatch. Consented calls the SFU
// is not recording yet are armed again, then expired audio is purged (R2).
const recordingSweepSteps = [
  { name: "recording re-arm", run: () => recordingUseCases.rearmStuckRecordings() },
  { name: "recording retention", run: () => recordingUseCases.purgeExpiredRecordings({ limit: MAX_SWEEP_PURGES }) },
];
let recordingSweepRunning = false;

// Rotated, logged-out and expired staff refresh tokens pile up (one row per refresh): delete them once they are past
// the grace window. Hourly by default, on its own timer so it never delays dispatch.
const tokenPurgeSteps = [{ name: "staff refresh token purge", run: () => authUseCases.purgeStaleRefreshTokens() }];
let tokenPurgeRunning = false;

const sweepTimer = setInterval(() => {
  if (sweepRunning || shuttingDown) return;
  sweepRunning = true;
  void runSweep(sweepSteps).finally(() => {
    sweepRunning = false;
  });
}, config.calls.sweepIntervalMs);
sweepTimer.unref();

const recordingSweepTimer = setInterval(() => {
  if (recordingSweepRunning || shuttingDown) return;
  recordingSweepRunning = true;
  void runSweep(recordingSweepSteps).finally(() => {
    recordingSweepRunning = false;
  });
}, config.calls.sweepIntervalMs);
recordingSweepTimer.unref();

function runTokenPurge() {
  if (tokenPurgeRunning || shuttingDown) return;
  tokenPurgeRunning = true;
  void runSweep(tokenPurgeSteps).finally(() => {
    tokenPurgeRunning = false;
  });
}
const tokenPurgeTimer = setInterval(runTokenPurge, config.tokens.staffRefreshPurgeIntervalMs);
tokenPurgeTimer.unref();
runTokenPurge(); // once at startup: a long-stopped dev database may hold a backlog

// After a restart no browser is connected yet: give agents one grace period to reconnect, then take the
// AVAILABLE/WRAP_UP ones that did not come back OFFLINE, so calls are not routed to dead browsers.
const absentAgentsTimer = setTimeout(() => {
  staffUseCases.takeAbsentAgentsOffline().catch((err) => logger.error("Taking absent agents offline failed", err));
}, config.agents.offlineGraceMs);
absentAgentsTimer.unref();

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(sweepTimer);
  clearInterval(recordingSweepTimer);
  clearInterval(tokenPurgeTimer);
  clearTimeout(absentAgentsTimer);
  logger.info(`${signal} received, shutting down`);
  dashboardUseCases.close();
  try {
    await signaling.close();
  } catch (err) {
    logger.error("Error closing signaling server", err);
  }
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
