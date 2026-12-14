// bun run e2e:recording
//
// Full-stack proof of consent-gated call recording (Task 6a). Starts its own SFU and backend (child processes, own
// ports), drives the real HTTP + Socket.IO APIs with two headless Chromium pages (fake microphone, real WebRTC
// into the SFU), and checks Oracle rows and the encrypted object in RustFS. Not part of `bun test`.
//
// Needs: an Oracle migrated through V6 that may keep test rows (default the throwaway localhost:1522/FREEPDB1;
// override with E2E_DB_CONNECT_STRING), RustFS with the bucket (`bun run storage:up`), the recording keys in .env,
// ffmpeg/ffprobe, and Chrome for Testing (see tests/sfu/chrome.ts). It resets the dev staff passwords on that DB.
// SFU_RECORDING_CHANNELS (stereo default | mono | blend) picks the merge layout; the audio checks follow it.
//
// Phases:
//   A. RECORDING_RETENTION_DAYS=365: GIVEN call → recording → playback → RBAC; DECLINED call → nothing recorded.
//   B. backend restarted with RECORDING_RETENTION_DAYS=1: GIVEN call → retain_until = stop + 1 day; then a clock
//      jump (retain_until moved into the past on the DB) → the retention sweep purges it → 410.
// Exit code 0 only when every check passes.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import oracledb from "oracledb";
import { io, type Socket } from "socket.io-client";
import { RECORDING_CHANNELS } from "../sfu/recording/merge";
import { findChrome, launchChrome, type Chrome, type ChromePage } from "../tests/sfu/chrome";
import { connect, describeTarget, type DbTarget } from "./lib/db";
import { checkE2eDbTarget } from "./lib/e2e-db-guard";
import { legBytes } from "./lib/recording-legs";

// ---------------------------------------------------------------------------------------------- settings

const env = process.env;
const DB_CONNECT = env.E2E_DB_CONNECT_STRING ?? "localhost:1522/FREEPDB1";
const BACKEND_PORT = Number(env.E2E_BACKEND_PORT ?? 3310);
const SFU_PORT = Number(env.E2E_SFU_PORT ?? 4110);
const SFU_RTC_PORT = Number(env.E2E_SFU_RTC_PORT ?? 44510);
const BACKEND = `http://127.0.0.1:${BACKEND_PORT}`;
const SFU = `http://127.0.0.1:${SFU_PORT}`;
const TALK_MS = 4000;
/** The SFU merge layout under test (stereo | mono | blend); checked in main() before anything starts. */
const CHANNELS = env.SFU_RECORDING_CHANNELS || "stereo";
const DAY_MS = 86_400_000;

const ffmpeg = Bun.which("ffmpeg") ?? Bun.which("ffmpeg", { PATH: "/opt/homebrew/bin:/usr/local/bin" });
const ffprobe = Bun.which("ffprobe") ?? Bun.which("ffprobe", { PATH: "/opt/homebrew/bin:/usr/local/bin" });
const chromePath = findChrome();

// ---------------------------------------------------------------------------------------------- checks

type Result = { name: string; ok: boolean; detail?: string };
const results: Result[] = [];

function check(name: string, ok: boolean, detail?: string): boolean {
  results.push({ name, ok, detail });
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  return ok;
}

/** A check whose failure makes the rest of the phase meaningless. */
function must(name: string, ok: boolean, detail?: string): void {
  if (!check(name, ok, detail)) throw new Error(`stopped after: ${name}`);
}

async function waitFor<T>(label: string, fn: () => Promise<T | null | undefined | false>, timeoutMs: number, everyMs = 250): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}${lastError instanceof Error ? `: ${lastError.message}` : ""}`);
    await Bun.sleep(everyMs);
  }
}

// ---------------------------------------------------------------------------------------------- services

type Service = { name: string; proc: ReturnType<typeof Bun.spawn>; log: string };
const services: Service[] = [];
let logDir = "";
let recordingDir = "";

function serviceEnv(retentionDays: number, pageOrigin: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return {
    ...out,
    NODE_ENV: "development",
    LOG_LEVEL: "info",
    PORT: String(BACKEND_PORT),
    DB_CONNECT_STRING: DB_CONNECT,
    CORS_ORIGINS: pageOrigin,
    CALL_SWEEP_INTERVAL_MS: "1000",
    SFU_URL: SFU,
    SFU_HOST: "127.0.0.1",
    SFU_PORT: String(SFU_PORT),
    SFU_RTC_PORT: String(SFU_RTC_PORT),
    SFU_WORKERS: "1",
    SFU_ANNOUNCED_IP: "127.0.0.1",
    SFU_LISTEN_IP: "127.0.0.1",
    SFU_RECORDING_ENABLED: "true",
    SFU_RECORDING_DIR: recordingDir,
    SFU_FFMPEG_PATH: ffmpeg ?? "ffmpeg",
    SFU_RECORDING_CHANNELS: CHANNELS,
    SFU_BACKEND_URL: BACKEND,
    RECORDING_ENABLED: "true",
    RECORDING_RETENTION_DAYS: String(retentionDays),
  };
}

async function startService(name: string, entry: string, envVars: Record<string, string>, healthUrl: string): Promise<Service> {
  const log = join(logDir, `${name}-${services.length}.log`);
  const proc = Bun.spawn(["bun", entry], { cwd: join(import.meta.dir, ".."), env: envVars, stdout: Bun.file(log), stderr: Bun.file(`${log}.err`) });
  const service = { name, proc, log };
  services.push(service);
  await waitFor(
    `${name} health`,
    async () => {
      if (proc.exitCode !== null) throw new Error(`${name} exited with ${proc.exitCode} (see ${log}.err)`);
      return (await fetch(healthUrl).catch(() => null))?.ok ?? false;
    },
    60_000,
    300,
  );
  return service;
}

async function stopService(service: Service): Promise<void> {
  if (service.proc.exitCode === null) {
    service.proc.kill("SIGTERM");
    const killed = await Promise.race([service.proc.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
    if (!killed) service.proc.kill("SIGKILL");
  }
  services.splice(services.indexOf(service), 1);
}

// ---------------------------------------------------------------------------------------------- HTTP

type ApiResult<T = any> = { status: number; body: { success: boolean; data: T; error?: { code: string; message: string } } };

async function api<T = any>(method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<ApiResult<T>> {
  const res = await fetch(BACKEND + path, {
    method,
    headers: {
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      "User-Agent": "e2e-recording",
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function apiOk<T = any>(method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<T> {
  const r = await api<T>(method, path, opts);
  if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${r.body?.error?.code ?? ""} ${r.body?.error?.message ?? ""}`);
  return r.body.data;
}

const login = async (email: string, password: string) => apiOk<{ token: string; staff: { id: number } }>("POST", "/api/auth/staff/login", { body: { email, password } });

// ---------------------------------------------------------------------------------------------- DB + storage

let dbTarget: DbTarget;

async function sql<T = Record<string, any>>(statement: string, binds: oracledb.BindParameters = {}): Promise<T[]> {
  const conn = await connect(dbTarget);
  try {
    const r = await conn.execute<T>(statement, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: true });
    return r.rows ?? [];
  } finally {
    await conn.close();
  }
}

const s3 = new Bun.S3Client({
  endpoint: env.S3_ENDPOINT ?? "http://localhost:9000",
  bucket: env.S3_BUCKET ?? "call-recordings",
  region: env.S3_REGION ?? "us-east-1",
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  virtualHostedStyle: false,
});

async function run(cmd: string[], stdin?: Uint8Array): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, stderr };
}

/** ffprobe of bytes: format, codec, channels, duration. null when ffprobe cannot read them. */
async function probe(bytes: Uint8Array): Promise<{ format: string; codec: string; channels: number; duration: number } | null> {
  const file = join(logDir, `probe-${crypto.randomUUID()}.bin`);
  await Bun.write(file, bytes);
  try {
    const r = await run([ffprobe!, "-v", "error", "-show_entries", "format=format_name,duration:stream=codec_name,channels", "-of", "json", file]);
    if (r.code !== 0) return null;
    const info = JSON.parse(r.stdout) as { format?: { format_name: string; duration: string }; streams?: { codec_name: string; channels: number }[] };
    if (!info.format || !info.streams?.length) return null;
    return { format: info.format.format_name, codec: info.streams[0]!.codec_name, channels: info.streams[0]!.channels, duration: Number.parseFloat(info.format.duration) };
  } finally {
    await rm(file, { force: true });
  }
}

async function channelPeakDb(bytes: Uint8Array, channel: 0 | 1): Promise<number> {
  const file = join(logDir, `peak-${crypto.randomUUID()}.ogg`);
  await Bun.write(file, bytes);
  try {
    const r = await run([ffmpeg!, "-hide_banner", "-nostdin", "-i", file, "-af", `pan=mono|c0=c${channel},volumedetect`, "-f", "null", "-"]);
    const m = r.stderr.match(/max_volume:\s*(-?[\d.]+|-inf) dB/);
    return !m || m[1] === "-inf" ? Number.NEGATIVE_INFINITY : Number.parseFloat(m[1]!);
  } finally {
    await rm(file, { force: true });
  }
}

const sha256 = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

// ---------------------------------------------------------------------------------------------- the call

let chrome: Chrome;
let pageUrl = "";
type Received = { event: string; data: any; at: number };

async function openPeer(): Promise<ChromePage> {
  const page = await chrome.newPage(pageUrl);
  await waitFor("call page script", async () => (await page.evaluate<string>("typeof joinCall")) === "function", 10_000, 100);
  return page;
}

const receivedBy = (page: ChromePage) => page.evaluate<Received[]>("received()");

type AgentSession = { token: string; staffId: number; socket: Socket; events: Received[] };

async function openAgent(email: string, password: string): Promise<AgentSession> {
  const { token, staff } = await login(email, password);
  const events: Received[] = [];
  const socket = io(BACKEND, { path: "/ws/signaling", auth: { token }, transports: ["websocket"], reconnection: false });
  socket.onAny((event, data) => events.push({ event, data, at: Date.now() }));
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("connect_error", (err) => reject(new Error(`agent socket: ${err.message}`)));
  });
  return { token, staffId: staff.id, socket, events };
}

type CallRun = { uuid: string; callId: number; armedAt: number | null; endedAt: number; caller: Received[]; agent: Received[] };

/** Guest call → agent answers → real media → consent → talk → agent ends. */
async function runCall(label: string, agent: AgentSession, decision: "GIVEN" | "DECLINED"): Promise<CallRun> {
  const deviceId = `e2e-rec-${crypto.randomUUID().slice(0, 12)}`;
  const guest = await apiOk<{ token: string }>("POST", "/api/guest/session", { body: { deviceId, guestName: "E2E Recording" } });
  const startRes = await api<{ uuid: string; session: { callToken: string } }>("POST", "/api/calls", { token: guest.token, body: { callReason: "BLOCK_CARD" } });
  must(`${label}: guest starts a call (201)`, startRes.status === 201, `status ${startRes.status}`);
  const { uuid } = startRes.body.data;
  const [found] = await sql<{ ID: number }>("SELECT id FROM call_session WHERE call_uuid = :uuid", { uuid });
  if (!found) throw new Error(`${label}: CALL_SESSION ${uuid} not found`);
  const callId = found.ID;

  const caller = await openPeer();
  const agentPage = await openPeer();
  try {
    await caller.evaluate(`joinCall(${JSON.stringify({ backend: BACKEND, token: startRes.body.data.session.callToken, uuid })})`);

    await apiOk("PUT", "/api/staff/me/availability", { token: agent.token, body: { availability: "AVAILABLE" } });
    await waitFor(`${label}: incoming_call`, async () => agent.events.some((e) => e.event === "incoming_call" && e.data?.call?.uuid === uuid), 20_000);
    const answered = await apiOk<{ session: { callToken: string } }>("POST", `/api/calls/${uuid}/answer`, { token: agent.token });
    await agentPage.evaluate(`joinCall(${JSON.stringify({ backend: BACKEND, token: answered.session.callToken, uuid })})`);

    await Promise.all([caller.evaluate("startMedia()"), agentPage.evaluate("startMedia()")]);
    const flowing = async (p: ChromePage) => {
      const s = await p.evaluate<{ inboundBytes: number; outboundBytes: number }>("mediaStats()");
      return s.inboundBytes > 2000 && s.outboundBytes > 2000 ? s : null;
    };
    const [cs, as] = await Promise.all([waitFor(`${label}: caller audio`, () => flowing(caller), 15_000), waitFor(`${label}: agent audio`, () => flowing(agentPage), 15_000)]);
    check(`${label}: real RTP both ways through the SFU`, true, `caller in ${cs.inboundBytes} B, agent in ${as.inboundBytes} B`);

    await waitFor(`${label}: consent_prompt`, async () => (await receivedBy(caller)).some((e) => e.event === "consent_prompt"), 10_000);
    await caller.evaluate(`sendConsent({decision:"${decision}"})`);
    const consentSeen = async (p: ChromePage) => (await receivedBy(p)).some((e) => e.event === "consent_recorded" && e.data?.decision === decision);
    await waitFor(`${label}: consent_recorded on both sockets`, async () => (await consentSeen(caller)) && (await consentSeen(agentPage)), 10_000);
    check(`${label}: consent_recorded ${decision} on CALLER and AGENT sockets`, true);

    let armedAt: number | null = null;
    const active = (events: Received[]) => events.find((e) => e.event === "recording_state" && e.data?.active === true);
    if (decision === "GIVEN") {
      const [ca, aa] = await waitFor(
        `${label}: recording_state active on both sockets`,
        async () => {
          const c = active(await receivedBy(caller));
          const a = active(await receivedBy(agentPage));
          return c && a ? [c, a] : null;
        },
        15_000,
      );
      armedAt = Date.parse(ca.data.startedAt);
      check(`${label}: recording_state {active:true} on CALLER and AGENT sockets`, ca.data.startedAt === aa.data.startedAt, `startedAt ${ca.data.startedAt}`);
    }

    await Bun.sleep(TALK_MS);
    if (decision === "GIVEN") {
      // Layout-independent: in mono/blend one voice alone passes the level checks on the merged file.
      const legs = await legBytes(join(recordingDir, uuid));
      check(`${label}: SFU wrote both legs (CALLER and AGENT segments non-empty)`, legs.caller > 0 && legs.agent > 0, JSON.stringify(legs));
    }
    if (decision === "DECLINED") {
      check(`${label}: no recording_state active on either socket`, !active(await receivedBy(caller)) && !active(await receivedBy(agentPage)));
    }
    const ended = await api("POST", `/api/calls/${uuid}/end`, { token: agent.token, body: { notes: "e2e recording" } });
    must(`${label}: agent ends the call`, ended.status === 200, `status ${ended.status}`);
    const endedAt = Date.now();

    if (decision === "GIVEN") {
      const inactive = (events: Received[]) => events.some((e) => e.event === "recording_state" && e.data?.active === false);
      await waitFor(
        `${label}: recording_state inactive on both sockets`,
        async () => inactive(await receivedBy(caller)) && inactive(await receivedBy(agentPage)),
        60_000,
        500,
      );
      check(`${label}: recording_state {active:false} on both sockets after RECORDING_STOPPED`, true);
    }
    return { uuid, callId, armedAt, endedAt, caller: await receivedBy(caller), agent: await receivedBy(agentPage) };
  } finally {
    await caller.evaluate("leave()").catch(() => undefined);
    await agentPage.evaluate("leave()").catch(() => undefined);
    await caller.close();
    await agentPage.close();
  }
}

type RecordingRow = {
  CALL_ID: number;
  CONSENT_ID: number;
  STORAGE_PATH: string;
  CHECKSUM: string;
  MIME_TYPE: string;
  SIZE_BYTES: number;
  DURATION_SEC: number;
  STARTED_AT: Date;
  STOPPED_AT: Date;
  RETAIN_UNTIL: Date;
  PURGED_AT: Date | null;
};

const recordingRow = async (callId: number) =>
  (await sql<RecordingRow>("SELECT * FROM call_recording WHERE call_id = :callId", { callId }))[0] ?? null;

const callEvents = (callId: number) =>
  sql<{ EVENT_TYPE: string; DETAIL: string | null }>("SELECT event_type, detail FROM call_event WHERE call_id = :callId ORDER BY created_at, id", { callId });

// ---------------------------------------------------------------------------------------------- phases

async function phaseA(password: string, supervisor: string, admin: string, agent: AgentSession): Promise<{ uuid: string; callId: number; playbackUrl: string }> {
  console.log("\n== Phase A: RECORDING_RETENTION_DAYS=365, consent GIVEN");
  const call = await runCall("A/GIVEN", agent, "GIVEN");
  const row = await waitFor("CALL_RECORDING row", () => recordingRow(call.callId), 30_000, 500);
  check("CALL_RECORDING row stored", true, `${row.SIZE_BYTES} B, ${row.DURATION_SEC} s`);
  const leftovers = await waitFor(
    "SFU plaintext cleanup",
    async () => !(await Bun.file(join(recordingDir, call.uuid, "manifest.json")).exists()),
    10_000,
  ).catch(() => false);
  check("SFU deleted its plaintext copy after delivery", leftovers === true);
  const window = (row.STOPPED_AT.getTime() - row.STARTED_AT.getTime()) / 1000;
  check("recording window ≈ consent → end", Math.abs(row.STARTED_AT.getTime() - call.armedAt!) < 1000 && Math.abs(row.STOPPED_AT.getTime() - call.endedAt) < 3000, `${window.toFixed(2)} s`);
  check("duration_sec = round(window)", Math.abs(row.DURATION_SEC - window) <= 1, `${row.DURATION_SEC} s vs ${window.toFixed(2)} s`);
  check("retain_until = stopped_at + 365 days", row.RETAIN_UNTIL.getTime() - row.STOPPED_AT.getTime() === 365 * DAY_MS, row.RETAIN_UNTIL.toISOString());
  check("purged_at is NULL", row.PURGED_AT === null);
  check("mime_type audio/ogg", row.MIME_TYPE.startsWith("audio/ogg"), row.MIME_TYPE);
  const [consent] = await sql<{ ID: number; DECISION: string }>("SELECT id, decision FROM recording_consent WHERE call_id = :callId", { callId: call.callId });
  check("CALL_RECORDING.consent_id is the call's GIVEN consent", consent?.DECISION === "GIVEN" && consent.ID === row.CONSENT_ID);
  const events = await callEvents(call.callId);
  const types = events.map((e) => e.EVENT_TYPE);
  check("CALL_EVENT has RECORDING_CONSENT_GIVEN, RECORDING_STARTED, RECORDING_STOPPED", ["RECORDING_CONSENT_GIVEN", "RECORDING_STARTED", "RECORDING_STOPPED"].every((t) => types.includes(t)), types.join(","));
  const stopped = events.find((e) => e.EVENT_TYPE === "RECORDING_STOPPED");
  check("RECORDING_STOPPED detail result=STORED", stopped?.DETAIL?.startsWith("result=STORED") ?? false, stopped?.DETAIL ?? "none");
  check("exactly one RECORDING_STARTED", types.filter((t) => t === "RECORDING_STARTED").length === 1);

  // The object in RustFS: encrypted, not playable as-is.
  const object = new Uint8Array(await s3.file(row.STORAGE_PATH).arrayBuffer());
  // "WREC1" | keyIdLen:u8 | keyId | iv(12) | ciphertext (= plain length) | tag(16)
  const sealedSize = row.SIZE_BYTES + 5 + 1 + (object[5] ?? 0) + 12 + 16;
  check("object size = size_bytes + envelope", object.length === sealedSize, `${object.length} B in bucket, size_bytes ${row.SIZE_BYTES}`);
  check("object starts with the WREC1 header", new TextDecoder().decode(object.subarray(0, 5)) === "WREC1");
  check("object is not an Ogg stream", new TextDecoder().decode(object.subarray(0, 4)) !== "OggS" && !new TextDecoder("latin1").decode(object).includes("OggS"));
  check("object is not playable (ffprobe rejects it)", (await probe(object)) === null);
  check("object checksum differs from the plain checksum", sha256(object) !== row.CHECKSUM);

  // Supervisor playback.
  const sup = await login(supervisor, password);
  const issued = await api<{ url: string; expiresAt: string }>("GET", `/api/calls/${call.uuid}/recording-url`, { token: sup.token });
  must("supervisor gets a recording-url (200)", issued.status === 200, `status ${issued.status}`);
  const playbackUrl = BACKEND + issued.body.data.url;
  const ranged = await fetch(playbackUrl, { headers: { Range: "bytes=0-99", "User-Agent": "e2e-recording" } });
  const head = new Uint8Array(await ranged.arrayBuffer());
  check("audio Range request → 206", ranged.status === 206, `status ${ranged.status}, ${ranged.headers.get("content-range")}`);
  check("Content-Range covers the plain file", ranged.headers.get("content-range") === `bytes 0-99/${row.SIZE_BYTES}`);
  check("decrypted bytes start with OggS", head.length === 100 && new TextDecoder().decode(head.subarray(0, 4)) === "OggS");
  const full = await fetch(playbackUrl, { headers: { "User-Agent": "e2e-recording" } });
  const plain = new Uint8Array(await full.arrayBuffer());
  check("full audio → 200 and matches the stored checksum", full.status === 200 && sha256(plain) === row.CHECKSUM, `status ${full.status}`);
  const info = await probe(plain);
  const expectedChannels = CHANNELS === "mono" ? 1 : 2;
  check(
    `decrypted file is ${CHANNELS} Ogg Opus (${expectedChannels} channel${expectedChannels === 1 ? "" : "s"})`,
    info?.format === "ogg" && info.codec === "opus" && info.channels === expectedChannels,
    JSON.stringify(info),
  );
  check("decrypted duration ≈ recording window", info !== null && Math.abs(info.duration - window) < 0.5, `${info?.duration.toFixed(2)} s vs ${window.toFixed(2)} s`);
  if (CHANNELS === "mono") {
    const peak = await channelPeakDb(plain, 0);
    check("mono channel non-silent", peak > -40, `${peak} dB`);
  } else {
    const peaks = { caller: await channelPeakDb(plain, 0), agent: await channelPeakDb(plain, 1) };
    const sides = CHANNELS === "blend" ? "caller mostly left, agent mostly right" : "caller left, agent right";
    check(`both channels non-silent (${sides})`, peaks.caller > -40 && peaks.agent > -40, JSON.stringify(peaks));
  }

  const access = await sql<{ ACTION: string; STAFF_ID: number }>("SELECT action, staff_id FROM recording_access WHERE call_id = :callId ORDER BY created_at, id", { callId: call.callId });
  check(
    "two RECORDING_ACCESS rows (ISSUED, STREAMED) for the supervisor",
    access.length === 2 && access[0]!.ACTION === "ISSUED" && access[1]!.ACTION === "STREAMED" && access.every((a) => a.STAFF_ID === sup.staff.id),
    access.map((a) => a.ACTION).join(","),
  );

  // Admin: list + metadata + access log, no audio.
  const adm = await login(admin, password);
  const list = await api<{ items: any[] }>("GET", "/api/recordings?pageSize=100", { token: adm.token });
  const item = list.body?.data?.items?.find((r: any) => r.callUuid === call.uuid);
  check("admin sees the recording in GET /api/recordings", list.status === 200 && item !== undefined, `status ${list.status}`);
  const [callRow] = await sql<{ CALL_REASON: string; VERIFICATION_STATUS: string; AGENT_ID: number }>(
    "SELECT call_reason, verification_status, agent_id FROM call_session WHERE id = :callId",
    { callId: call.callId },
  );
  check(
    "list join: callReason / verificationStatus / agentId match CALL_SESSION",
    item?.callReason === callRow!.CALL_REASON && item?.verificationStatus === callRow!.VERIFICATION_STATUS && item?.agentId === callRow!.AGENT_ID,
    `${item?.callReason}/${item?.verificationStatus}/${item?.agentId} vs ${callRow!.CALL_REASON}/${callRow!.VERIFICATION_STATUS}/${callRow!.AGENT_ID}`,
  );
  check("list item: consentTextVersion, durationSec, retainUntil", !!item?.consentTextVersion && item?.durationSec === row.DURATION_SEC && item?.retainUntil === row.RETAIN_UNTIL.toISOString());
  const meta = await api<any>("GET", `/api/calls/${call.uuid}/recording`, { token: adm.token });
  const timelineTypes: string[] = meta.body?.data?.timeline?.map((e: any) => e.type) ?? [];
  check("admin GET /recording: metadata + timeline", meta.status === 200 && timelineTypes.includes("RECORDING_STARTED"), timelineTypes.join(","));
  const log = await api<{ items: any[] }>("GET", `/api/calls/${call.uuid}/recording/access`, { token: adm.token });
  check("admin sees the access log (2 entries)", log.status === 200 && log.body.data.items.length === 2, `status ${log.status}`);
  const denied = await api("GET", `/api/calls/${call.uuid}/recording-url`, { token: adm.token });
  check("admin recording-url → 403", denied.status === 403, `status ${denied.status}`);
  const accessAfter = await sql("SELECT 1 FROM recording_access WHERE call_id = :callId", { callId: call.callId });
  check("admin's 403 wrote no access row", accessAfter.length === 2);

  console.log("\n== Phase A: consent DECLINED");
  const declined = await runCall("A/DECLINED", agent, "DECLINED");
  await Bun.sleep(5000); // room closed: give a stray recording time to show up
  const declinedEvents = (await callEvents(declined.callId)).map((e) => e.EVENT_TYPE);
  check("DECLINED: RECORDING_CONSENT_DECLINED event", declinedEvents.includes("RECORDING_CONSENT_DECLINED"), declinedEvents.join(","));
  check("DECLINED: no RECORDING_STARTED / RECORDING_STOPPED", !declinedEvents.includes("RECORDING_STARTED") && !declinedEvents.includes("RECORDING_STOPPED"));
  check("DECLINED: no CALL_RECORDING row", (await recordingRow(declined.callId)) === null);
  const declinedMeta = await api("GET", `/api/calls/${declined.uuid}/recording`, { token: adm.token });
  check("DECLINED: GET /recording → 404", declinedMeta.status === 404, `status ${declinedMeta.status}`);

  return { uuid: call.uuid, callId: call.callId, playbackUrl };
}

async function phaseB(password: string, supervisor: string, agent: AgentSession, earlier: { callId: number; retainUntil: Date }) {
  console.log("\n== Phase B: RECORDING_RETENTION_DAYS=1, clock jump, purge");
  const call = await runCall("B/GIVEN", agent, "GIVEN");
  const row = await waitFor("CALL_RECORDING row", () => recordingRow(call.callId), 30_000, 500);
  check("retain_until = stopped_at + 1 day", row.RETAIN_UNTIL.getTime() - row.STOPPED_AT.getTime() === DAY_MS, row.RETAIN_UNTIL.toISOString());
  const before = await recordingRow(earlier.callId);
  check("phase A row keeps its 365-day retain_until (not rewritten)", before?.RETAIN_UNTIL.getTime() === earlier.retainUntil.getTime());
  check("object present before the purge", await s3.file(row.STORAGE_PATH).exists());

  const sup = await login(supervisor, password);
  const issued = await apiOk<{ url: string }>("GET", `/api/calls/${call.uuid}/recording-url`, { token: sup.token });

  // Clock jump: one day passes. The backend's clock is real, so the row's retain_until moves into the past instead.
  await sql("UPDATE call_recording SET retain_until = SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '1' MINUTE WHERE call_id = :callId", { callId: call.callId });
  const purged = await waitFor("retention sweep purge", async () => ((await recordingRow(call.callId))?.PURGED_AT ? recordingRow(call.callId) : null), 30_000, 500);
  check("purged_at set by the retention sweep", purged!.PURGED_AT !== null, purged!.PURGED_AT!.toISOString());
  check("object deleted from the bucket", !(await s3.file(row.STORAGE_PATH).exists()));
  check("metadata row kept after purge", purged!.STORAGE_PATH === row.STORAGE_PATH && purged!.CHECKSUM === row.CHECKSUM);
  const url = await api("GET", `/api/calls/${call.uuid}/recording-url`, { token: sup.token });
  check("recording-url after purge → 410", url.status === 410, `status ${url.status}`);
  const audio = await fetch(BACKEND + issued.url);
  check("playback with a token issued before the purge → 410", audio.status === 410, `status ${audio.status}`);
  const list = await apiOk<{ items: any[] }>("GET", "/api/recordings?pageSize=100", { token: sup.token });
  check("purged recording hidden from the default list", !list.items.some((r: any) => r.callUuid === call.uuid));
  const withPurged = await apiOk<{ items: any[] }>("GET", "/api/recordings?pageSize=100&includePurged=true", { token: sup.token });
  const purgedItem = withPurged.items.find((r: any) => r.callUuid === call.uuid);
  check("includePurged=true lists it with purgedAt", purgedItem?.purgedAt === purged!.PURGED_AT!.toISOString());
  const phaseA = await recordingRow(earlier.callId);
  check("phase A recording untouched by the purge", phaseA?.PURGED_AT === null && (await s3.file(phaseA.STORAGE_PATH).exists()));
}

// ---------------------------------------------------------------------------------------------- main

async function main(): Promise<void> {
  if (!ffmpeg || !ffprobe) throw new Error("ffmpeg/ffprobe not found");
  if (!(RECORDING_CHANNELS as readonly string[]).includes(CHANNELS)) {
    throw new Error(`SFU_RECORDING_CHANNELS must be one of ${RECORDING_CHANNELS.join(", ")} (got "${CHANNELS}")`);
  }
  if (!chromePath) throw new Error("Chrome for Testing not found (set CHROME_BIN)");
  if (env.NODE_ENV === "production") throw new Error("refusing to run with NODE_ENV=production");
  const guard = checkE2eDbTarget({ target: DB_CONNECT, appConnectString: env.DB_CONNECT_STRING, allowAppDb: env.E2E_ALLOW_APP_DB === "1" });
  if (!guard.ok) {
    throw new Error(`refusing E2E target ${DB_CONNECT}: ${guard.reason}; point E2E_DB_CONNECT_STRING at a throwaway loopback DB on another port (or set E2E_ALLOW_APP_DB=1)`);
  }
  if (!env.DB_USER || !env.DB_PASSWORD) throw new Error("missing DB_USER/DB_PASSWORD in .env");
  dbTarget = { user: env.DB_USER, password: env.DB_PASSWORD, connectString: DB_CONNECT };
  console.log(`target: ${describeTarget(dbTarget)}, storage ${env.S3_ENDPOINT}/${env.S3_BUCKET}, recording layout ${CHANNELS}`);
  logDir = await mkdtemp(join(tmpdir(), "e2e-recording-"));
  recordingDir = join(logDir, "sfu-recordings");
  console.log(`service logs: ${logDir}`);

  // Loginable dev staff with a one-off password.
  const password = `E2e-${crypto.randomUUID()}`;
  const seeded = Bun.spawnSync(["bun", join(import.meta.dir, "seed-dev-staff.ts")], {
    env: { ...(env as Record<string, string>), DB_CONNECT_STRING: DB_CONNECT, DEV_STAFF_PASSWORD: password },
    stdout: "pipe",
    stderr: "pipe",
  });
  must("dev staff seeded", seeded.exitCode === 0, seeded.stderr.toString().trim().split("\n").pop());

  // The call pages: same bundle as the apps would use (socket.io-client + mediasoup-client).
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "e2e", "call-peer.ts")], target: "browser" });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const script = await built.outputs[0]!.text();
  const web = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/") return new Response(`<!doctype html><meta charset="utf-8"><script type="module" src="/peer.js"></script>`, { headers: { "Content-Type": "text/html" } });
      if (path === "/peer.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
      return new Response("not found", { status: 404 });
    },
  });
  pageUrl = `http://127.0.0.1:${web.port}/`;
  chrome = await launchChrome(chromePath);

  try {
    const pageOrigin = `http://127.0.0.1:${web.port}`;
    await startService("sfu", "sfu/index.ts", serviceEnv(365, pageOrigin), `${SFU}/health`);
    let backend = await startService("backend", "src/index.ts", serviceEnv(365, pageOrigin), `${BACKEND}/health`);
    const sfuHealth = (await (await fetch(`${SFU}/health`)).json()) as { recording: { enabled: boolean } };
    must("SFU recording enabled (webhook key + ffmpeg)", sfuHealth.recording.enabled === true);

    const supervisor = "supervisor@dev.local";
    const admin = "admin@dev.local";
    // A clean agent: no call left over from an interrupted run.
    const sup = await login(supervisor, password);
    const agent1 = await login("agent1@dev.local", password);
    for (const status of ["QUEUED", "RINGING"]) {
      const stale = await apiOk<{ items: { uuid: string }[] }>("GET", `/api/calls?status=${status}&pageSize=100`, { token: sup.token });
      for (const c of stale.items) await api("POST", `/api/calls/${c.uuid}/cancel-queued`, { token: sup.token });
    }
    await api("POST", `/api/staff/${agent1.staff.id}/force-offline`, { token: sup.token, body: { endActiveCall: true } });

    let agent = await openAgent("agent1@dev.local", password);
    const a = await phaseA(password, supervisor, admin, agent);
    const aRow = (await recordingRow(a.callId))!;

    agent.socket.disconnect();
    await stopService(backend);
    backend = await startService("backend", "src/index.ts", serviceEnv(1, pageOrigin), `${BACKEND}/health`);
    agent = await openAgent("agent1@dev.local", password);
    await phaseB(password, supervisor, agent, { callId: a.callId, retainUntil: aRow.RETAIN_UNTIL });
    agent.socket.disconnect();
  } finally {
    await chrome.close();
    await web.stop(true);
  }
}

let fatal: unknown = null;
try {
  await main();
} catch (err) {
  fatal = err;
  check("fatal", false, err instanceof Error ? err.message : String(err));
} finally {
  for (const s of [...services].reverse()) await stopService(s);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${results.length - failed.length}/${results.length} checks passed`);
for (const f of failed) console.log(`  FAIL  ${f.name}${f.detail ? `  (${f.detail})` : ""}`);
if (failed.length === 0 && fatal === null) {
  await rm(logDir, { recursive: true, force: true });
} else if (logDir) {
  console.log(`service logs kept in ${logDir}`);
}
process.exit(failed.length === 0 && fatal === null ? 0 : 1);
