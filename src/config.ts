import { z } from "zod";

// The ONLY place that reads process.env. Bun loads .env automatically.

// `KEY=` in .env arrives as "", treat it as "not set".
const optional = z.preprocess((v) => (v === "" ? undefined : v), z.string().optional());

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "silent"]).default("info"),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    ),

  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().min(1),
  DB_CONNECT_STRING: z.string().min(1),

  // Required once the realtime module (TURN credentials) is built.
  TURN_SECRET: optional,

  // Wondr Core Service (core-sim/ locally). /mb/** needs the API key in production (spec §9).
  CORE_BANKING_URL: z.url().default("http://localhost:4000"),
  CORE_BANKING_API_KEY: optional,
  CORE_BANKING_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),

  // Call dispatch & background timeout sweeps
  CALL_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  CALL_RING_TIMEOUT_SEC: z.coerce.number().int().positive().default(30),
  CALL_MISSED_TIMEOUT_MINUTES: z.coerce.number().int().positive().default(5),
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
    },
    turnSecret: env.TURN_SECRET,
    coreBanking: {
      baseUrl: env.CORE_BANKING_URL,
      apiKey: env.CORE_BANKING_API_KEY,
      timeoutMs: env.CORE_BANKING_TIMEOUT_MS,
    },
    calls: {
      sweepIntervalMs: env.CALL_SWEEP_INTERVAL_MS,
      ringTimeoutMs: env.CALL_RING_TIMEOUT_SEC * 1000,
      missedTimeoutMs: env.CALL_MISSED_TIMEOUT_MINUTES * 60_000,
    },
  } as const;
}

export type Config = ReturnType<typeof loadConfig>;
export const config: Config = loadConfig();
