// Wondr Core Simulator entry: TZ=UTC, dedicated Oracle pool ("core-sim"), Express app, graceful shutdown.
import oracledb from "oracledb";
import { createCoreSimApp } from "./app";
import { loadCoreSimConfig } from "./config";
import { makeJwtSigner } from "./crypto";
import { makeOracleCoreStore } from "./store";

process.env.TZ = "UTC";
oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;

process.on("uncaughtException", (err) => {
  console.error("[core-sim] Uncaught exception:", err);
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  console.error("[core-sim] Unhandled rejection:", reason);
  process.exit(1);
});

const config = loadCoreSimConfig();

let pool: oracledb.Pool;
try {
  pool = await oracledb.createPool({
    poolAlias: "core-sim",
    user: config.db.user,
    password: config.db.password,
    connectString: config.db.connectString,
    poolMin: 1,
    poolMax: 5,
    poolIncrement: 1,
  });
  const conn = await pool.getConnection();
  await conn.close();
  console.info(`[core-sim] Oracle pool ready (${config.db.user}@${config.db.connectString})`);
} catch (err) {
  console.error(`[core-sim] Cannot connect to Oracle as ${config.db.user}@${config.db.connectString}:`, err);
  process.exit(1);
}

const signer = makeJwtSigner(config.jwt);
const store = makeOracleCoreStore(pool);
const app = createCoreSimApp({
  store,
  signer,
  apiKey: config.apiKey,
  devPassword: config.devPassword,
  corsOrigins: config.corsOrigins,
});

const server = app.listen(config.port, () => {
  console.info(
    `[core-sim] Listening on http://localhost:${config.port} (${config.nodeEnv}, kid=${signer.kid}, apiKey=${config.apiKey ? "enabled" : "open"})`,
  );
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`[core-sim] ${signal} received, shutting down`);
  server.close();
  try {
    await pool.close(10);
  } catch (err) {
    console.error("[core-sim] Error closing Oracle pool:", err);
  }
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
