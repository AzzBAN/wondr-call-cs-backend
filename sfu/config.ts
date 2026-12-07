import { networkInterfaces } from "node:os";
import { z } from "zod";

// The ONLY file in sfu/ that reads process.env.

const optionalString = z.preprocess((v) => (v === "" ? undefined : v), z.string().optional());

const SfuEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  SFU_HOST: z.string().min(1).default("127.0.0.1"),
  SFU_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  SFU_API_KEY: z.string().min(16),
  SFU_RTC_PORT: z.coerce.number().int().min(1024).max(65535).default(44400),
  SFU_WORKERS: z.coerce.number().int().min(1).max(32).default(1),
  SFU_ANNOUNCED_IP: optionalString,
  SFU_LISTEN_IP: optionalString,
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
  };
}
