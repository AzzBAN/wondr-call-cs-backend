import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// config.ts validates process.env at import, so each case imports it in a child process with exactly
// this env (cwd is an empty dir so no .env is auto-loaded).
const configPath = join(import.meta.dir, "../src/config.ts");
const cwd = mkdtempSync(join(tmpdir(), "cfg-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
const key = (fill: number) => Buffer.alloc(32, fill).toString("base64");

const BASE: Record<string, string> = {
  DB_USER: "u",
  DB_PASSWORD: "p",
  DB_CONNECT_STRING: "localhost/x",
  JWT_SECRET: "j".repeat(32),
  TURN_SECRET: "t".repeat(32),
  SFU_API_KEY: "s".repeat(32),
};
const RECORDING: Record<string, string> = {
  RECORDING_ENABLED: "true",
  S3_ACCESS_KEY_ID: "dev-access-key-123",
  S3_SECRET_ACCESS_KEY: "dev-secret-key-1234567890",
  RECORDING_ENCRYPTION_KEYS: `k1:${key(1)},k0:${key(2)}`,
  RECORDING_ACTIVE_KEY_ID: "k1",
  SFU_WEBHOOK_KEY: "w".repeat(32),
};

async function load(env: Record<string, string>) {
  const proc = Bun.spawn(
    [process.execPath, "-e", `import(${JSON.stringify(configPath)}).then((m) => console.log(JSON.stringify(m.config.recording)))`],
    { cwd, env: { PATH: process.env.PATH ?? "", ...BASE, ...env }, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { ok: (await proc.exited) === 0, recording: out.trim() ? JSON.parse(out) : null, err };
}

describe("recording config", () => {
  test("defaults: recording off, nothing else required", async () => {
    const r = await load({});
    expect(r.ok).toBe(true);
    expect(r.recording).toMatchObject({
      enabled: false,
      urlTtlSec: 300,
      retentionDays: 365,
      maxBytes: 64 * 1024 * 1024,
      storage: { endpoint: "http://localhost:9000", bucket: "call-recordings", region: "us-east-1" },
    });
  });

  test("an empty RECORDING_ENABLED counts as unset", async () => {
    const r = await load({ RECORDING_ENABLED: "" });
    expect(r.ok).toBe(true);
    expect(r.recording.enabled).toBe(false);
  });

  test("enabled with a complete setup", async () => {
    const r = await load(RECORDING);
    expect(r.ok).toBe(true);
    expect(r.recording.enabled).toBe(true);
  });

  test.each([
    ["S3_ACCESS_KEY_ID", ""],
    ["S3_SECRET_ACCESS_KEY", ""],
    ["SFU_WEBHOOK_KEY", "short"],
    ["RECORDING_ENCRYPTION_KEYS", ""],
    ["RECORDING_ENCRYPTION_KEYS", `k1:${Buffer.alloc(16).toString("base64")}`],
    ["RECORDING_ACTIVE_KEY_ID", "missing"],
  ])("enabled but %s=%p is refused", async (name, value) => {
    const r = await load({ ...RECORDING, [name]: value });
    expect(r.ok).toBe(false);
    expect(r.err).toContain("Invalid environment variables");
  });

  test("retention days are bounded 1..3650", async () => {
    expect((await load({ RECORDING_RETENTION_DAYS: "0" })).ok).toBe(false);
    expect((await load({ RECORDING_RETENTION_DAYS: "3651" })).ok).toBe(false);
    expect((await load({ RECORDING_RETENTION_DAYS: "30" })).recording.retentionDays).toBe(30);
  });

  test("the RustFS default key is fine in development but refused in staging", async () => {
    const dev = { ...RECORDING, S3_ACCESS_KEY_ID: "rustfsadmin", S3_SECRET_ACCESS_KEY: "rustfsadmin" };
    expect((await load(dev)).ok).toBe(true);
    expect((await load({ ...dev, NODE_ENV: "staging" })).ok).toBe(false);
  });

  test("production needs https S3, a webhook key different from the SFU key, and the core banking key", async () => {
    const prod = { ...RECORDING, NODE_ENV: "production", CORE_BANKING_API_KEY: "c".repeat(20), S3_ENDPOINT: "https://s3.example.com" };
    expect((await load(prod)).ok).toBe(true);
    expect((await load({ ...prod, S3_ENDPOINT: "http://rustfs:9000" })).ok).toBe(false);
    expect((await load({ ...prod, SFU_WEBHOOK_KEY: BASE.SFU_API_KEY! })).ok).toBe(false);
  });
});
