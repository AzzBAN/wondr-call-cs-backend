import { networkInterfaces } from "node:os";
import { z } from "zod";
import { RECORDING_CHANNELS, type RecordingChannels } from "./recording/merge";

// The ONLY file in sfu/ that reads process.env.

const optionalString = z.preprocess((v) => (v === "" ? undefined : v), z.string().optional());
const emptyIsUnset = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === "" ? undefined : v), schema);
const booleanFlag = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

export const WEBHOOK_KEY_MIN = 16;

const SfuEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  SFU_HOST: z.string().min(1).default("127.0.0.1"),
  SFU_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  SFU_API_KEY: z.string().min(16),
  SFU_RTC_PORT: z.coerce.number().int().min(1024).max(65535).default(44400),
  SFU_WORKERS: z.coerce.number().int().min(1).max(32).default(1),
  SFU_ANNOUNCED_IP: optionalString,
  SFU_LISTEN_IP: optionalString,
  SFU_RECORDING_ENABLED: emptyIsUnset(booleanFlag.default(true)),
  SFU_RECORDING_DIR: emptyIsUnset(z.string().min(1).default("./.recordings")),
  SFU_FFMPEG_PATH: emptyIsUnset(z.string().min(1).default("ffmpeg")),
  SFU_RECORDING_MAX_SEC: emptyIsUnset(z.coerce.number().int().min(1).max(86_400).default(7200)),
  SFU_RECORDING_CHANNELS: emptyIsUnset(z.enum(RECORDING_CHANNELS).default("stereo")),
  SFU_RECORDING_ORPHAN_MS: emptyIsUnset(z.coerce.number().int().min(0).max(24 * 60 * 60_000).default(120_000)),
  SFU_BACKEND_URL: emptyIsUnset(z.url({ protocol: /^https?$/ }).default("http://localhost:3000")),
  // Not validated here: a missing or short key disables recording (with a warning) instead of stopping the SFU.
  SFU_WEBHOOK_KEY: emptyIsUnset(z.string().optional()),
});

export type SfuConfig = {
  nodeEnv: "development" | "test" | "staging" | "production";
  host: string;
  port: number;
  apiKey: string;
  /** Worker i listens (UDP and TCP) on rtcPort + i. */
  rtcPort: number;
  workers: number;
  /** IP that clients put in their ICE candidates. */
  announcedIp: string;
  /** Local address the RTC ports bind to. */
  listenIp: string;
  recording: SfuRecordingConfig;
};

export type SfuRecordingConfig = {
  enabled: boolean;
  /** Plaintext segments and merged files live only here. */
  dir: string;
  ffmpegPath: string;
  maxSec: number;
  /**
   * Merged file layout: "stereo" (caller left, agent right), "mono" (both mixed) or "blend" (stereo, each voice 70/30
   * in both ears). Read at startup: applies to every merge this process runs, including outbox leftovers.
   */
  channels: RecordingChannels;
  /** How long a RECORDING left by a crash waits for its room to be re-armed before it is merged. */
  orphanMs: number;
  /** Where the delivery outbox posts recordings (the backend). */
  backendUrl: string;
  /** X-Api-Key for the backend's ingest webhook. null when missing or shorter than 16 chars: no recording, no delivery. */
  webhookKey: string | null;
};

/** First non-internal IPv4 of this machine, the right answer for local development. */
export function detectLanIpv4(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string | null {
  for (const addresses of Object.values(interfaces)) {
    for (const a of addresses ?? []) {
      if (a.family === "IPv4" && !a.internal) return a.address;
    }
  }
  return null;
}

/** Validates the SFU environment variables and returns a typed configuration object. */
export function loadSfuConfig(
  rawEnv: Record<string, string | undefined> = process.env,
  detectIp: () => string | null = detectLanIpv4,
): SfuConfig {
  const parsed = SfuEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid SFU environment variables (see .env.example):\n${problems}`);
  }
  const env = parsed.data;

  if (env.SFU_RTC_PORT + env.SFU_WORKERS - 1 > 65535) {
    throw new Error("Invalid SFU environment variables: SFU_RTC_PORT + SFU_WORKERS exceeds port 65535");
  }

  const announcedIp = env.SFU_ANNOUNCED_IP ?? detectIp();
  if (!announcedIp) {
    throw new Error("SFU_ANNOUNCED_IP is empty and no LAN IPv4 address was found; set it to the IP clients can reach");
  }
  if (env.NODE_ENV === "production" && env.SFU_ANNOUNCED_IP === undefined) {
    throw new Error("Set SFU_ANNOUNCED_IP to the public IP of this server in production");
  }

  return {
    nodeEnv: env.NODE_ENV,
    host: env.SFU_HOST,
    port: env.SFU_PORT,
    apiKey: env.SFU_API_KEY,
    rtcPort: env.SFU_RTC_PORT,
    workers: env.SFU_WORKERS,
    announcedIp,
    // With a detected LAN IP, bind to exactly that one: container NATs (local coturn) drop UDP replies whose
    // source address is picked by the OS for a 0.0.0.0 socket. A server behind 1:1 NAT has no such interface.
    listenIp: env.SFU_LISTEN_IP ?? (env.SFU_ANNOUNCED_IP === undefined ? announcedIp : "0.0.0.0"),
    recording: {
      enabled: env.SFU_RECORDING_ENABLED,
      dir: env.SFU_RECORDING_DIR,
      ffmpegPath: env.SFU_FFMPEG_PATH,
      maxSec: env.SFU_RECORDING_MAX_SEC,
      channels: env.SFU_RECORDING_CHANNELS,
      orphanMs: env.SFU_RECORDING_ORPHAN_MS,
      backendUrl: env.SFU_BACKEND_URL,
      webhookKey: env.SFU_WEBHOOK_KEY !== undefined && env.SFU_WEBHOOK_KEY.length >= WEBHOOK_KEY_MIN ? env.SFU_WEBHOOK_KEY : null,
    },
  };
}
