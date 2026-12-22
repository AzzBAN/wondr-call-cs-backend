import { z } from "zod";
import { parseRecordingKeys } from "./gateways/recording-storage/recording-cipher";

// The ONLY place that reads process.env. Bun loads .env automatically.

// `KEY=` in .env arrives as "", treat it as "not set".
const optional = z.preprocess((v) => (v === "" ? undefined : v), z.string().optional());

const list = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((s) =>
      s
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    );

const bool = z.preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false")).transform((v) => v === "true");

const seconds = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "silent"]).default("info"),
  CORS_ORIGINS: list("http://localhost:3000"),

  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().min(1),
  DB_CONNECT_STRING: z.string().min(1),
  // Oracle connection pool. Raise DB_POOL_MAX for many simultaneous calls (the database's own session limit is the ceiling).
  DB_POOL_MIN: z.coerce.number().int().min(1).default(5),
  DB_POOL_MAX: z.coerce.number().int().min(1).default(40),
  DB_POOL_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),

  // Reverse-proxy hops in front of the app, so rate limits see the real client IP (0 = none).
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),

  // Our own HS256 tokens (staff login, guest session, call signaling) + opaque staff refresh token (shared/tokens.ts).
  JWT_SECRET: z.string().min(32),
  STAFF_TOKEN_TTL_SEC: seconds(15 * 60),
  STAFF_REFRESH_TOKEN_TTL_SEC: seconds(7 * 86_400),
  // Housekeeping of STAFF_REFRESH_TOKEN: rows revoked/expired longer ago than the grace are deleted (the grace is how
  // long a replayed rotated token is still caught as theft); the purge runs once per interval.
  STAFF_REFRESH_PURGE_GRACE_SEC: seconds(86_400),
  STAFF_REFRESH_PURGE_INTERVAL_SEC: seconds(3600),
  GUEST_TOKEN_TTL_SEC: seconds(15 * 60),
  CALL_TOKEN_TTL_SEC: seconds(3600),

  // Customer tokens are issued by Wondr Auth (RS256) and checked against its JWKS.
  WONDR_JWKS_URL: z.url().default("http://localhost:4000/wondr/.well-known/jwks.json"),
  WONDR_JWT_ISSUER: z.string().min(1).default("http://localhost:4000/wondr"),
  WONDR_JWT_AUDIENCE: z.string().min(1).default("wondr-cs"),

  // coturn: same secret as coturn/.env (coturn/README.md).
  TURN_SECRET: z.string().min(32),
  TURN_URLS: list("turn:localhost:3478?transport=udp,turn:localhost:3478?transport=tcp"),
  TURN_CREDENTIAL_TTL: seconds(3600),

  // Media server control API (sfu/).
  SFU_URL: z.url().default("http://localhost:4100"),
  SFU_API_KEY: z.string().min(16),
  SFU_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),

  // Call recording (opt-in). Audio is AES-256-GCM encrypted before it goes to the S3 bucket (RustFS, rustfs/README.md).
  RECORDING_ENABLED: bool,
  S3_ENDPOINT: z.url().default("http://localhost:9000"),
  S3_BUCKET: z.string().min(3).default("call-recordings"),
  S3_REGION: z.string().min(1).default("us-east-1"),
  S3_ACCESS_KEY_ID: optional,
  S3_SECRET_ACCESS_KEY: optional,
  // Deadline of one storage operation (put/get/delete/ping); no answer in time = 502, and the sweep moves on.
  S3_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  // "k2026a:<base64 of 32 random bytes>,k2025b:<...>"; objects carry the id of the key that sealed them.
  RECORDING_ENCRYPTION_KEYS: optional,
  RECORDING_ACTIVE_KEY_ID: optional,
  RECORDING_URL_TTL_SEC: seconds(300),
  RECORDING_MAX_BYTES: z.coerce.number().int().positive().default(64 * 1024 * 1024),
  RECORDING_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(365),
  // Shared with the SFU (sent as X-Api-Key to /internal/sfu/**). Required when recording is enabled.
  SFU_WEBHOOK_KEY: optional,

  // Wondr Core Service (core-sim/ locally). /mb/** needs the API key in production (spec §9).
  CORE_BANKING_URL: z.url().default("http://localhost:4000"),
  CORE_BANKING_API_KEY: optional,
  CORE_BANKING_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),

  // Call dispatch, timeouts and background sweeps (PRD §10 decision #4)
  CALL_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  CALL_RING_TIMEOUT_SEC: seconds(30),
  // How long a rejected call is not offered back to the agent who rejected it (0 = at once).
  CALL_REJECT_COOLDOWN_SEC: z.coerce.number().int().nonnegative().default(30),
  CALL_MISSED_EMERGENCY_SEC: seconds(180),
  CALL_MISSED_STANDARD_SEC: seconds(300),
  CALL_RECONNECT_GRACE_SEC: seconds(45),
  // How often an agent gets a hold_reminder while a call stays on hold (never auto-resumes).
  CALL_HOLD_REMIND_SEC: seconds(60),
  AGENT_WRAP_UP_SEC: seconds(30),
  // How long an agent's browser may be disconnected before an AVAILABLE agent goes OFFLINE.
  AGENT_OFFLINE_GRACE_SEC: seconds(15),
  TICKET_WAITING_EXPIRY_DAYS: z.coerce.number().int().positive().default(7),

  // Abuse protection: requests allowed per 15 minutes (PRD §9.4)
  RATE_LIMIT_GUEST_SESSION_PER_DEVICE: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_GUEST_SESSION_PER_IP: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_TICKET_LOOKUP_PER_IP: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_STAFF_LOGIN_PER_IP: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_STAFF_REFRESH_PER_IP: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_SIGNALING_HANDSHAKE_PER_IP: z.coerce.number().int().positive().default(300),
}).superRefine((env, ctx) => {
  const problem = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  const relaxed = env.NODE_ENV === "development" || env.NODE_ENV === "test";

  if (env.RECORDING_ENABLED) {
    if (!env.S3_ACCESS_KEY_ID) problem("S3_ACCESS_KEY_ID", "Required when RECORDING_ENABLED=true");
    if (!env.S3_SECRET_ACCESS_KEY) problem("S3_SECRET_ACCESS_KEY", "Required when RECORDING_ENABLED=true");
    if (!env.SFU_WEBHOOK_KEY || env.SFU_WEBHOOK_KEY.length < 16) {
      problem("SFU_WEBHOOK_KEY", "Required (min 16 characters) when RECORDING_ENABLED=true");
    }
    if (!env.RECORDING_ENCRYPTION_KEYS || !env.RECORDING_ACTIVE_KEY_ID) {
      problem("RECORDING_ENCRYPTION_KEYS", "RECORDING_ENCRYPTION_KEYS and RECORDING_ACTIVE_KEY_ID are required when RECORDING_ENABLED=true");
    } else {
      try {
        parseRecordingKeys(env.RECORDING_ENCRYPTION_KEYS, env.RECORDING_ACTIVE_KEY_ID);
      } catch (err) {
        problem("RECORDING_ENCRYPTION_KEYS", err instanceof Error ? err.message : "invalid");
      }
    }
    if (!relaxed) {
      // RustFS ships with rustfsadmin/rustfsadmin; never accept it outside local development.
      if (env.S3_ACCESS_KEY_ID === "rustfsadmin") problem("S3_ACCESS_KEY_ID", "The RustFS default key is not allowed here");
      if (env.S3_SECRET_ACCESS_KEY === "rustfsadmin") problem("S3_SECRET_ACCESS_KEY", "The RustFS default key is not allowed here");
    }
    if (env.NODE_ENV === "production") {
      if (!env.S3_ENDPOINT.startsWith("https://")) problem("S3_ENDPOINT", "Must be https:// in production");
      if (env.SFU_WEBHOOK_KEY === env.SFU_API_KEY) problem("SFU_WEBHOOK_KEY", "Must differ from SFU_API_KEY in production");
    }
  }

  if (env.NODE_ENV === "production" && !env.CORE_BANKING_API_KEY) {
    ctx.addIssue({ code: "custom", path: ["CORE_BANKING_API_KEY"], message: "Required in production" });
  }
});

function loadConfig() {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment variables (see .env.example):\n${problems}`);
  }
  const env = parsed.data;

  return {
    nodeEnv: env.NODE_ENV,
    port: env.PORT,
    logLevel: env.LOG_LEVEL,
    corsOrigins: env.CORS_ORIGINS,
    db: {
      user: env.DB_USER,
      password: env.DB_PASSWORD,
      connectString: env.DB_CONNECT_STRING,
      pool: { min: env.DB_POOL_MIN, max: env.DB_POOL_MAX, queueTimeoutMs: env.DB_POOL_QUEUE_TIMEOUT_MS },
    },
    trustProxyHops: env.TRUST_PROXY_HOPS,
    tokens: {
      secret: env.JWT_SECRET,
      staffTtlSec: env.STAFF_TOKEN_TTL_SEC,
      staffRefreshTtlSec: env.STAFF_REFRESH_TOKEN_TTL_SEC,
      staffRefreshPurgeGraceMs: env.STAFF_REFRESH_PURGE_GRACE_SEC * 1000,
      staffRefreshPurgeIntervalMs: env.STAFF_REFRESH_PURGE_INTERVAL_SEC * 1000,
      guestTtlSec: env.GUEST_TOKEN_TTL_SEC,
      callTtlSec: env.CALL_TOKEN_TTL_SEC,
      recordingTtlSec: env.RECORDING_URL_TTL_SEC,
    },
    wondrAuth: {
      jwksUrl: env.WONDR_JWKS_URL,
      issuer: env.WONDR_JWT_ISSUER,
      audience: env.WONDR_JWT_AUDIENCE,
    },
    turn: {
      secret: env.TURN_SECRET,
      urls: env.TURN_URLS,
      ttlSec: env.TURN_CREDENTIAL_TTL,
    },
    mediaServer: {
      baseUrl: env.SFU_URL,
      apiKey: env.SFU_API_KEY,
      timeoutMs: env.SFU_TIMEOUT_MS,
    },
    recording: {
      enabled: env.RECORDING_ENABLED,
      storage: {
        endpoint: env.S3_ENDPOINT,
        bucket: env.S3_BUCKET,
        region: env.S3_REGION,
        accessKeyId: env.S3_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? "",
      },
      encryptionKeys: env.RECORDING_ENCRYPTION_KEYS ?? "",
      activeKeyId: env.RECORDING_ACTIVE_KEY_ID ?? "",
      urlTtlSec: env.RECORDING_URL_TTL_SEC,
      maxBytes: env.RECORDING_MAX_BYTES,
      storageTimeoutMs: env.S3_TIMEOUT_MS,
      retentionDays: env.RECORDING_RETENTION_DAYS,
      webhookKey: env.SFU_WEBHOOK_KEY ?? "",
    },
    coreBanking: {
      baseUrl: env.CORE_BANKING_URL,
      apiKey: env.CORE_BANKING_API_KEY,
      timeoutMs: env.CORE_BANKING_TIMEOUT_MS,
    },
    calls: {
      sweepIntervalMs: env.CALL_SWEEP_INTERVAL_MS,
      ringTimeoutMs: env.CALL_RING_TIMEOUT_SEC * 1000,
      rejectCooldownMs: env.CALL_REJECT_COOLDOWN_SEC * 1000,
      missedEmergencyMs: env.CALL_MISSED_EMERGENCY_SEC * 1000,
      missedStandardMs: env.CALL_MISSED_STANDARD_SEC * 1000,
      reconnectGraceMs: env.CALL_RECONNECT_GRACE_SEC * 1000,
      holdRemindMs: env.CALL_HOLD_REMIND_SEC * 1000,
    },

    agents: {
      wrapUpMs: env.AGENT_WRAP_UP_SEC * 1000,
      offlineGraceMs: env.AGENT_OFFLINE_GRACE_SEC * 1000,
    },
    tickets: {
      waitingExpiryMs: env.TICKET_WAITING_EXPIRY_DAYS * 86_400_000,
    },
    rateLimits: {
      windowMs: 15 * 60_000,
      guestSessionPerDevice: env.RATE_LIMIT_GUEST_SESSION_PER_DEVICE,
      guestSessionPerIp: env.RATE_LIMIT_GUEST_SESSION_PER_IP,
      ticketLookupPerIp: env.RATE_LIMIT_TICKET_LOOKUP_PER_IP,
      staffLoginPerIp: env.RATE_LIMIT_STAFF_LOGIN_PER_IP,
      staffRefreshPerIp: env.RATE_LIMIT_STAFF_REFRESH_PER_IP,
      signalingHandshakePerIp: env.RATE_LIMIT_SIGNALING_HANDSHAKE_PER_IP,
    },
  } as const;
}

export type Config = ReturnType<typeof loadConfig>;
export const config: Config = loadConfig();
