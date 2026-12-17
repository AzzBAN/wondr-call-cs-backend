// bun run load:calls -- --calls 20 --hold 30 --ramp 10 [--sfu] [--consent]
//
// Runs N calls at the same time against an ALREADY RUNNING backend (+ SFU with --sfu): N guest callers and N agents,
// real REST + Socket.IO (/ws/signaling), and samples CPU / memory of the backend and SFU processes meanwhile.
// Without --media no audio is sent; with --sfu each call also creates the mediasoup room and both transports (the SFU's
// per-call allocation cost). With --media every caller and agent is a real WebRTC peer (one headless Chrome hosts them all,
// scripts/load/media-peer.ts): DTLS/ICE over UDP to the SFU and a synthetic speech-like Opus stream both ways, so the SFU,
// coturn and (with --consent) the recording pipeline carry real load. The SFU's UDP port range must be reachable from here.
// The peers are spread over several Chrome processes (--media-browsers, default one per 25 calls): one Chrome opens only one
// WebSocket handshake at a time per server and caps WebSockets and peer connections, which a big run would hit long before the server.
//
// Admin (creates/reuses the N load agents): LOAD_ADMIN_EMAIL / LOAD_ADMIN_PASSWORD (default admin@dev.local / DEV_STAFF_PASSWORD).
// Load agents: loadagent<i>@load.local with LOAD_AGENT_PASSWORD (default "LoadTest#12345").
// Start the backend with the rate limits raised, e.g.:
//   RATE_LIMIT_GUEST_SESSION_PER_IP=100000 RATE_LIMIT_STAFF_LOGIN_PER_IP=100000 RATE_LIMIT_SIGNALING_HANDSHAKE_PER_IP=100000 bun run start
// Cleanup: --cleanup [--dry-run] deactivates every loadagent<N>@load.local (and ends their stuck calls); a later run reactivates them.
// Hold: the timer starts when every call is up, so all N calls overlap for --hold seconds (peak concurrency is reported).
// Flags: --calls N (20) --hold SEC (30, counted from the moment ALL calls are up) --ramp SEC (10, calls start spread over it) --backend URL --consent --sfu --media [--media-port 5173] [--media-parallel 10] [--setup-parallel 20] [--stall-timeout 90] [--media-browsers auto] --yes (required for a non-local backend)
import { io, type Socket } from "socket.io-client";
import { startMediaHost, type MediaHost } from "./load/media-host";

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const opt = (name: string, def: string) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1]! : def);

const CALLS = Number(opt("calls", "20"));
const HOLD_MS = Number(opt("hold", "30")) * 1000;
const RAMP_MS = Number(opt("ramp", "10")) * 1000;
const BACKEND = opt("backend", process.env.LOAD_BACKEND ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const SFU_MODE = flag("sfu");
const CONSENT = flag("consent");
const MEDIA = flag("media");
const MEDIA_PORT = Number(opt("media-port", "5173"));
const MEDIA_PARALLEL = Number(opt("media-parallel", "10"));
const SETUP_PARALLEL = Number(opt("setup-parallel", "20"));
const MEDIA_BROWSERS = Number(opt("media-browsers", "0")) || Math.max(1, Math.ceil(CALLS / 25));
const STALL_MS = Number(opt("stall-timeout", "90")) * 1000;
let media: MediaHost | null = null;
const ADMIN_EMAIL = process.env.LOAD_ADMIN_EMAIL ?? "admin@dev.local";
const ADMIN_PASSWORD = process.env.LOAD_ADMIN_PASSWORD ?? process.env.DEV_STAFF_PASSWORD ?? "";
const AGENT_PASSWORD = process.env.LOAD_AGENT_PASSWORD ?? "LoadTest#12345";
const RUN = crypto.randomUUID().slice(0, 8);

// ---------------------------------------------------------------------------------------------- metrics

const timings = new Map<string, number[]>();
const errors = new Map<string, number>();
const counters = { started: 0, ongoing: 0, ended: 0, failed: 0, agentFailed: 0, endSeenByPoll: 0 };

function record(name: string, ms: number) {
  const list = timings.get(name) ?? [];
  list.push(ms);
  timings.set(name, list);
}
function fail(where: string, err: unknown) {
  // Call ids are replaced so the same failure on many calls is counted as one error.
  const key = `${where}: ${err instanceof Error ? err.message : String(err)}`.split("\n")[0]!.replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, ":uuid").slice(0, 240);
  if (!errors.has(key)) console.log(`  ! new error: ${key}`);
  errors.set(key, (errors.get(key) ?? 0) + 1);
}
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] ?? 0;

// ---------------------------------------------------------------------------------------------- http

type Envelope<T> = { success: boolean; data: T; error?: { code: string; message: string }; server_message?: string };

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
/** No response, a 5xx, or a Cloudflare 52x: the request may or may not have been carried out. Anything else is the server saying no. */
const isTransient = (err: unknown) => !(err instanceof ApiError) || err.status >= 500;

async function api<T = any>(label: string, method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<T> {
  const t0 = performance.now();
  let res: Response;
  try {
    res = await fetch(BACKEND + path, {
      method,
      headers: { ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}), ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch (err) {
    record(label, performance.now() - t0);
    throw new Error(`${method} ${path} -> no response (${(err as Error).message})`);
  }
  record(label, performance.now() - t0);
  const body = (await res.json().catch(() => null)) as Envelope<T> | null;
  if (!res.ok || !body?.success) {
    // server_message (the internal cause, e.g. an ORA-/NJS- error) is only sent by non-production servers.
    const detail = body
      ? `${body.error?.code ?? ""} ${body.error?.message ?? ""}${body.server_message ? ` [${body.server_message}]` : ""}`
      : res.status >= 520 && res.status <= 530
        ? "(Cloudflare could not get an answer from the origin: server overloaded, or its proxy/TLS refused the connection)"
        : "(not a JSON response)";
    throw new ApiError(`${method} ${path} -> ${res.status} ${detail}`.trim(), res.status);
  }
  return body.data;
}

// ---------------------------------------------------------------------------------------------- sockets

type Ack<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

function connectSocket(label: string, token: string, hook?: (s: Socket) => void): Promise<Socket> {
  const t0 = performance.now();
  const s = io(BACKEND, { path: "/ws/signaling", auth: { token }, transports: ["websocket"], reconnection: false });
  hook?.(s);
  return new Promise((resolve, reject) => {
    s.once("connect", () => {
      record(label, performance.now() - t0);
      resolve(s);
    });
    s.once("connect_error", (e) => reject(new Error(`${label}: ${e.message}`)));
  });
}

function emitAck<T = any>(label: string, s: Socket, event: string, payload: unknown = {}): Promise<T> {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    s.timeout(15_000).emit(event, payload, (err: Error | null, res: Ack<T>) => {
      record(label, performance.now() - t0);
      if (err) return reject(new Error(`${event}: no ack`));
      if (res.ok) resolve(res.data);
      else reject(new Error(`${event}: ${res.error.code}`));
    });
  });
}

function waitEvent<T = any>(s: Socket, event: string, match: (d: T) => boolean, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      s.off(event, on);
      reject(new Error(`timeout waiting ${event}`));
    }, ms);
    const on = (d: T) => {
      if (!match(d)) return;
      clearTimeout(timer);
      s.off(event, on);
      resolve(d);
    };
    s.on(event, on);
  });
}

// ---------------------------------------------------------------------------------------------- agents

type Agent = { index: number; token: string; staffId: number; socket: Socket };

type StaffRow = { id: number; email: string; isActive: boolean; agent: { availability: string } | null };
const LOAD_AGENT_EMAIL = /^loadagent\d+@load\.local$/;

async function adminToken(): Promise<string> {
  if (!ADMIN_PASSWORD) throw new Error("set LOAD_ADMIN_PASSWORD (or DEV_STAFF_PASSWORD) for the admin account");
  const admin = await api<{ token: string }>("admin_login", "POST", "/api/auth/staff/login", { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  return admin.token;
}

/** Every loadagent<i>@load.local account, active or not. The staff search matches names ("Load Agent N"), not email substrings; the email pattern is checked here. */
async function listLoadAgents(token: string): Promise<StaffRow[]> {
  const found: StaffRow[] = [];
  for (let page = 1; ; page++) {
    const res = await api<{ items: StaffRow[]; total?: number }>("list_staff", "GET", `/api/staff?q=${encodeURIComponent("Load Agent")}&role=AGENT&page=${page}&pageSize=100`, { token });
    found.push(...res.items.filter((s) => LOAD_AGENT_EMAIL.test(s.email)));
    if (res.items.length < 100) return found;
  }
}

async function ensureAgents(): Promise<void> {
  const token = await adminToken();
  const existing = new Map((await listLoadAgents(token)).map((s) => [s.email, s]));
  const slot = makeLimiter(SETUP_PARALLEL);
  let prepared = 0;
  await Promise.all(
    Array.from({ length: CALLS }, (_, i) =>
      slot(async () => {
        const email = `loadagent${i}@load.local`;
        const row = existing.get(email);
        if (row?.agent && row.agent.availability !== "OFFLINE") {
          // Left over from an aborted run (BUSY on a call nobody is connected to): reset it, ending that call.
          await api("force_offline", "POST", `/api/staff/${row.id}/force-offline`, { token, body: { endActiveCall: true } });
        }
        if (!row) {
          await api("create_agent", "POST", "/api/staff", {
            token,
            body: { fullName: `Load Agent ${i}`, email, password: AGENT_PASSWORD, role: "AGENT", employeeCode: `LOAD-${i}` },
          });
        } else if (!row.isActive) {
          await api("reactivate_agent", "PATCH", `/api/staff/${row.id}`, { token, body: { isActive: true, password: AGENT_PASSWORD } });
        }
        if (++prepared % 100 === 0) console.log(`  ${prepared}/${CALLS} agent accounts ready`);
      }),
    ),
  );
}

/** --cleanup: takes every load agent offline (ending any stuck call) and deactivates it. --dry-run only lists them. */
async function cleanupAgents(): Promise<void> {
  const token = await adminToken();
  const agents = await listLoadAgents(token);
  const active = agents.filter((a) => a.isActive);
  console.log(`found ${agents.length} load agents (${active.length} active) matching loadagent<N>@load.local`);
  if (flag("dry-run")) {
    for (const a of agents) console.log(`  ${a.isActive ? "active  " : "inactive"} ${a.email} (id ${a.id}, ${a.agent?.availability ?? "?"})`);
    return;
  }
  let done = 0;
  for (const a of active) {
    try {
      if (a.agent && a.agent.availability !== "OFFLINE") await api("force_offline", "POST", `/api/staff/${a.id}/force-offline`, { token, body: { endActiveCall: true } });
      await api("deactivate_agent", "DELETE", `/api/staff/${a.id}`, { token });
      done++;
    } catch (e) {
      fail("cleanup", e);
    }
  }
  console.log(`deactivated ${done}/${active.length} load agents`);
  for (const [k, n] of errors) console.log(`  ${n}x ${k}`);
  process.exit(errors.size ? 1 : 0);
}

async function startAgent(i: number): Promise<Agent> {
  const login = await api<{ token: string; staff: { id: number } }>("agent_login", "POST", "/api/auth/staff/login", {
    body: { email: `loadagent${i}@load.local`, password: AGENT_PASSWORD },
  });
  const socket = await connectSocket("agent_socket_connect", login.token);
  await api("agent_available", "PUT", "/api/staff/me/availability", { token: login.token, body: { availability: "AVAILABLE" } });
  return { index: i, token: login.token, staffId: login.staff.id, socket };
}

// ---------------------------------------------------------------------------------------------- one call
// Dispatch hands a call to ANY available agent, so callers and agents are independent: a caller waits until its call is
// ONGOING (whichever agent took it), and an agent serves whichever call rings it.

const FINISHED = ["ENDED", "FAILED", "CANCELLED", "MISSED"];

// Hold barrier: the hold timer starts only once every call is up (or has failed), so all N calls overlap for HOLD_MS.
const BARRIER_MAX_MS = RAMP_MS + 120_000;
const stats = { up: 0, lost: 0, active: 0, peak: 0, fullAtMs: 0 };
let releaseBarrier!: () => void;
const barrier = new Promise<void>((resolve) => (releaseBarrier = resolve));
const barrierOrTimeout = () => Promise.race([barrier, Bun.sleep(BARRIER_MAX_MS)]);
let runStart = 0;
function barrierCheck() {
  if (stats.up + stats.lost >= (MEDIA ? CALLS * 2 : CALLS) && !stats.fullAtMs) {
    stats.fullAtMs = performance.now() - runStart;
    releaseBarrier();
  }
}
function callUp() {
  stats.up++;
  stats.active++;
  stats.peak = Math.max(stats.peak, stats.active);
  barrierCheck();
}
function agentUp() {
  stats.up++;
  barrierCheck();
}
function callLost() {
  stats.lost++;
  barrierCheck();
}

async function sfuSetup(s: Socket): Promise<void> {
  if (!SFU_MODE) return;
  await emitAck("sfu_rtp_caps", s, "get_rtp_capabilities");
  await emitAck("sfu_transport_send", s, "create_transport", { direction: "send" });
  await emitAck("sfu_transport_recv", s, "create_transport", { direction: "recv" });
}

/** Caller gives up: a queued/ringing call must be cancelled, an ongoing one hung up (the other endpoint answers 409). */
async function dropCall(uuid: string, token: string): Promise<void> {
  const cancelled = await api("call_cancel", "POST", `/api/calls/${uuid}/cancel`, { token }).then(() => true, () => false);
  if (!cancelled) await api("call_cleanup", "POST", `/api/calls/${uuid}/hang-up`, { token }).catch(() => undefined);
}

function makeLimiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}
/** Chrome gathers ICE and runs DTLS for every peer; starting them all at once overloads it and makes transports time out. */
const mediaSlot = makeLimiter(MEDIA_PARALLEL);

/** Calls in flight, so Ctrl+C can end them instead of leaving them for the server's 45 s connection-lost timeout. */
const callerTokens = new Map<string, string>();
const agentOfCall = new Map<string, Agent>();
const agents: Agent[] = [];
let stopping = false;

/** One call into the Chrome page, timed like the REST/socket steps. */
async function mcall<T = unknown>(label: string, name: string, arg?: unknown): Promise<T> {
  const t0 = performance.now();
  try {
    return await media!.call<T>(name, arg);
  } finally {
    record(label, performance.now() - t0);
  }
}

/** Calls whose agent side broke after answering; the agent ended them, so the caller must not count them as a success. */
const agentAborted = new Set<string>();

/** Back to AVAILABLE after a lost ring (a ring timeout makes the agent AWAY; until it fires the server still has it BUSY). */
async function becomeAvailable(agent: Agent): Promise<void> {
  for (let i = 0; i < 20 && !stopping; i++) {
    try {
      await api("agent_available", "PUT", "/api/staff/me/availability", { token: agent.token, body: { availability: "AVAILABLE" } });
      return;
    } catch {
      await Bun.sleep(3000);
    }
  }
}

/**
 * Waits for a ringing call and answers it, the way an agent clicks "Answer" again when it did not work:
 * - no response / 5xx / Cloudflare 52x: retried while the call still rings. Such an attempt may still have gone through,
 *   so a 409 after it is checked against the call session before giving up;
 * - 409 (the ring expired, the call moved on): back to AVAILABLE and wait for the next ring.
 * Returns null when nothing rings before `deadline` (performance.now() time).
 */
async function answerNext(agent: Agent, deadline: number): Promise<{ uuid: string; callToken: string } | null> {
  while (!stopping) {
    const left = deadline - performance.now();
    if (left <= 0) return null;
    const incoming = await waitEvent<{ call: { uuid: string }; ringExpiresAt?: string }>(agent.socket, "incoming_call", () => true, left).catch(() => null);
    if (!incoming) return null;
    const uuid = incoming.call.uuid;
    const ringEnd = Date.parse(incoming.ringExpiresAt ?? "") || Date.now() + 30_000;
    let triedBefore = false;
    for (;;) {
      try {
        const answered = await api<{ session: { callToken: string } }>("call_answer", "POST", `/api/calls/${uuid}/answer`, { token: agent.token });
        return { uuid, callToken: answered.session.callToken };
      } catch (err) {
        if (isTransient(err) && Date.now() + 1500 < ringEnd) {
          fail("agent (answer retried)", err);
          triedBefore = true;
          await Bun.sleep(1000);
          continue;
        }
        if (triedBefore) {
          const mine = await api<{ call: { status: string }; session: { callToken: string } }>("call_session", "POST", `/api/calls/${uuid}/session`, { token: agent.token }).catch(() => null);
          if (mine?.call.status === "ONGOING") return { uuid, callToken: mine.session.callToken };
        }
        fail("agent (answer lost, waiting for the next ring)", err);
        break;
      }
    }
    await becomeAvailable(agent);
  }
  return null;
}

/**
 * The agent ends the call. No response / 5xx / 52x are retried; a 409 means it was over already (the caller hung up). When the
 * agent cannot end it, the caller hangs up instead, so no caller is left waiting in a call nobody serves.
 */
async function agentEnd(agent: Agent, uuid: string, notes: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await api("call_end", "POST", `/api/calls/${uuid}/end`, { token: agent.token, body: { notes } });
      return;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) return;
      if (!isTransient(err) || attempt >= 4) {
        const token = callerTokens.get(uuid);
        if (token) await api("call_cleanup", "POST", `/api/calls/${uuid}/hang-up`, { token }).catch(() => undefined);
        throw err;
      }
      fail("agent (end retried)", err);
      await Bun.sleep(1000 * attempt);
    }
  }
}

async function runCallerMedia(index: number, delayMs: number): Promise<void> {
  await Bun.sleep(delayMs);
  const sid = `c${index}`;
  let uuid = "";
  let token = "";
  let isUp = false;
  let finished = false;
  try {
    counters.started++;
    const t0 = performance.now();
    const guest = await api<{ token: string }>("guest_session", "POST", "/api/guest/session", { body: { deviceId: `load-${RUN}-${index}`, guestName: `Load ${index}` } });
    const created = await api<{ uuid: string; session: { callToken: string } }>("call_create", "POST", "/api/calls", { token: guest.token, body: { callReason: "GENERAL" } });
    uuid = created.uuid;
    token = created.session.callToken;
    callerTokens.set(uuid, token);
    await mcall("caller_socket_connect", "join", { sid, backend: BACKEND, token, uuid });
    const status = await mcall<string>("caller_wait_answer", "waitStatus", { sid, any: ["ONGOING", ...FINISHED], timeoutMs: RAMP_MS + 90_000 });
    if (status !== "ONGOING") throw new Error(`call ended before ONGOING (${status})`);
    record("setup_to_ongoing", performance.now() - t0);
    counters.ongoing++;
    if (CONSENT) await mcall("consent_ack", "consent", { sid, decision: "GIVEN" });
    await mediaSlot(() => mcall("caller_media_start", "startMedia", { sid }));
    callUp();
    isUp = true;
    // The call_state event normally tells us; the REST poll is a safety net (and shows when the browser socket missed it).
    // It starts only when the agents are due to end the calls: polling every call during the hold is load the test adds itself.
    let seen = false;
    const poll = (async () => {
      await barrierOrTimeout();
      await Bun.sleep(HOLD_MS + 5000);
      while (!seen) {
        await Bun.sleep(5000);
        const r = await api<{ status: string }>("end_poll", "GET", `/api/calls/${uuid}/queue-position`, { token }).catch(() => null);
        if (r && FINISHED.includes(r.status)) return "poll" as const;
      }
      return "socket" as const;
    })();
    const socketEnd = mcall("caller_wait_end", "waitStatus", { sid, any: FINISHED, timeoutMs: BARRIER_MAX_MS + HOLD_MS + 60_000 }).then(() => "socket" as const);
    const how = await Promise.race([socketEnd, poll]).finally(() => (seen = true));
    socketEnd.catch(() => undefined);
    finished = true;
    if (agentAborted.has(uuid)) throw new Error("the agent side failed and ended the call");
    if (how === "poll") counters.endSeenByPoll++;
    stats.active--;
    counters.ended++;
  } catch (err) {
    counters.failed++;
    fail("caller", err);
    if (isUp) stats.active--;
    else callLost();
    if (uuid && !finished) await dropCall(uuid, token);
  } finally {
    callerTokens.delete(uuid);
    await media!.call("leave", { sid }).catch(() => undefined);
  }
}

async function runAgentMedia(agent: Agent): Promise<void> {
  const sid = `a${agent.index}`;
  let isUp = false;
  let uuid = "";
  let ending = false;
  try {
    const answered = await answerNext(agent, runStart + BARRIER_MAX_MS);
    if (!answered) return callLost();
    uuid = answered.uuid;
    agentOfCall.set(uuid, agent);
    await mcall("agent_call_socket_connect", "join", { sid, backend: BACKEND, token: answered.callToken, uuid });
    await mediaSlot(() => mcall("agent_media_start", "startMedia", { sid }));
    agentUp();
    isUp = true;
    await barrierOrTimeout();
    await Bun.sleep(HOLD_MS);
    ending = true;
    await agentEnd(agent, uuid, "load test");
  } catch (err) {
    if (!isUp) callLost();
    counters.agentFailed++;
    fail("agent", err);
    if (uuid && !ending) {
      agentAborted.add(uuid);
      await agentEnd(agent, uuid, "load test: agent side failed").catch(() => undefined);
    }
  } finally {
    agentOfCall.delete(uuid);
    await media!.call("leave", { sid }).catch(() => undefined);
  }
}

async function runCaller(index: number, delayMs: number): Promise<void> {
  await Bun.sleep(delayMs);
  let socket: Socket | null = null;
  let uuid = "";
  let token = "";
  let isUp = false;
  let finished = false;
  try {
    counters.started++;
    const t0 = performance.now();
    const guest = await api<{ token: string }>("guest_session", "POST", "/api/guest/session", { body: { deviceId: `load-${RUN}-${index}`, guestName: `Load ${index}` } });
    const created = await api<{ uuid: string; session: { callToken: string } }>("call_create", "POST", "/api/calls", { token: guest.token, body: { callReason: "GENERAL" } });
    uuid = created.uuid;
    token = created.session.callToken;
    callerTokens.set(uuid, token);

    let status = "";
    const waiters: (() => void)[] = [];
    socket = await connectSocket("caller_socket_connect", token, (s) => {
      s.on("call_state", (d: { status: string }) => {
        status = d.status;
        for (const w of waiters.splice(0)) w();
      });
    });
    const until = (pred: (st: string) => boolean, ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (pred(status)) return resolve();
        const timer = setTimeout(() => reject(new Error(`caller timeout, call stuck in ${status || "?"}`)), ms);
        const check = () => (pred(status) ? (clearTimeout(timer), resolve()) : void waiters.push(check));
        waiters.push(check);
      });

    await until((st) => st === "ONGOING" || FINISHED.includes(st), RAMP_MS + 90_000);
    if (status !== "ONGOING") throw new Error(`call ended before ONGOING (${status})`);
    record("setup_to_ongoing", performance.now() - t0);
    counters.ongoing++;

    if (CONSENT) {
      const prompt = await waitEvent<{ textVersion: string; nonce: string }>(socket, "consent_prompt", () => true, 15_000);
      await emitAck("consent_ack", socket, "consent", { callUuid: uuid, decision: "GIVEN", textVersion: prompt.textVersion, nonce: prompt.nonce, deviceInfo: "load-test" });
    }
    await sfuSetup(socket);
    callUp();
    isUp = true;
    await until((st) => FINISHED.includes(st), BARRIER_MAX_MS + HOLD_MS + 60_000);
    finished = true;
    if (agentAborted.has(uuid)) throw new Error("the agent side failed and ended the call");
    stats.active--;
    counters.ended++;
  } catch (err) {
    counters.failed++;
    fail("caller", err);
    if (isUp) stats.active--;
    else callLost();
    if (uuid && !finished) await dropCall(uuid, token);
  } finally {
    socket?.disconnect();
    callerTokens.delete(uuid);
  }
}

async function runAgent(agent: Agent): Promise<void> {
  let socket: Socket | null = null;
  let uuid = "";
  let ending = false;
  try {
    const answered = await answerNext(agent, runStart + BARRIER_MAX_MS);
    if (!answered) return;
    uuid = answered.uuid;
    agentOfCall.set(uuid, agent);
    socket = await connectSocket("agent_call_socket_connect", answered.callToken);
    await sfuSetup(socket);
    await barrierOrTimeout();
    await Bun.sleep(HOLD_MS);
    ending = true;
    await agentEnd(agent, uuid, "load test");
  } catch (err) {
    counters.agentFailed++;
    fail("agent", err);
    if (uuid && !ending) {
      agentAborted.add(uuid);
      await agentEnd(agent, uuid, "load test: agent side failed").catch(() => undefined);
    }
  } finally {
    agentOfCall.delete(uuid);
    socket?.disconnect();
  }
}

// ---------------------------------------------------------------------------------------------- resource sampling

async function pidOnPort(port: number): Promise<number | null> {
  const out = await Bun.$`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`.quiet().nothrow().text();
  return Number(out.split("\n")[0]) || null;
}

type Sample = { cpu: number; rssMb: number; threads: number };
async function sample(pid: number): Promise<Sample | null> {
  const out = (await Bun.$`ps -o %cpu=,rss= -p ${pid}`.quiet().nothrow().text()).trim().split(/\s+/);
  if (out.length < 2) return null;
  return { cpu: Number(out[0]), rssMb: Number(out[1]) / 1024, threads: 0 };
}

async function startSampler(targets: Record<string, number | null>) {
  const series: Record<string, Sample[]> = {};
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      for (const [name, pid] of Object.entries(targets)) {
        if (!pid) continue;
        const s = await sample(pid);
        if (s) (series[name] ??= []).push(s);
      }
      await Bun.sleep(1000);
    }
  })();
  return { series, stop: async () => ((stop = true), await loop) };
}

// ---------------------------------------------------------------------------------------------- main

/** Ctrl+C: end every call in flight (agent ends it, or the caller hangs up), take the agents offline, stop Chrome, print what failed. A second Ctrl+C quits at once. */
async function shutdown(): Promise<void> {
  if (stopping) process.exit(130);
  stopping = true;
  console.log(`\nstopping: ending ${new Set([...callerTokens.keys(), ...agentOfCall.keys()]).size} active calls (Ctrl+C again to quit at once) ...`);
  const uuids = new Set([...callerTokens.keys(), ...agentOfCall.keys()]);
  await Promise.race([
    Promise.allSettled(
      [...uuids].map((uuid) => {
        const agent = agentOfCall.get(uuid);
        return agent
          ? api("call_end", "POST", `/api/calls/${uuid}/end`, { token: agent.token, body: { notes: "load test aborted" } })
          : dropCall(uuid, callerTokens.get(uuid)!);
      }),
    ),
    Bun.sleep(15_000),
  ]);
  await Promise.race([Promise.allSettled(agents.map((a) => api("agent_offline", "PUT", "/api/staff/me/availability", { token: a.token, body: { availability: "OFFLINE" } }))), Bun.sleep(5000)]);
  await media?.close().catch(() => undefined);
  console.log(`calls: started ${counters.started}, reached ONGOING ${counters.ongoing}, ended ${counters.ended}, failed ${counters.failed}`);
  if (errors.size) {
    console.log("errors so far:");
    for (const [k, n] of errors) console.log(`  ${n}x ${k}`);
  }
  process.exit(130);
}

if (!flag("cleanup")) console.log(`load test: ${CALLS} concurrent calls, hold ${HOLD_MS / 1000}s, ramp ${RAMP_MS / 1000}s, backend ${BACKEND}${MEDIA ? ", REAL MEDIA (Chrome WebRTC peers)" : SFU_MODE ? ", SFU transports" : ""}${CONSENT ? ", consent" : ""}`);
const health = await fetch(`${BACKEND}/health`).catch(() => null);
if (!health?.ok) throw new Error(`backend not reachable at ${BACKEND}/health`);

const backendUrl = new URL(BACKEND);
const REMOTE = !["localhost", "127.0.0.1", "::1"].includes(backendUrl.hostname);
if (REMOTE && !flag("yes")) {
  throw new Error(`${BACKEND} is not local. This creates loadagent*@load.local staff, guest callers and real calls in that environment, and those agents compete with real agents for dispatch. Prefer staging; re-run with --yes to confirm.`);
}
if (flag("cleanup")) {
  await cleanupAgents();
  process.exit(0);
}
if (REMOTE) console.log("remote target: CPU/memory sampling skipped (watch the server with top/docker stats/your monitoring)");
const sampler = await startSampler({
  backend: REMOTE ? null : await pidOnPort(Number(backendUrl.port || 80)),
  sfu: SFU_MODE && !REMOTE ? await pidOnPort(Number(process.env.SFU_PORT ?? 4100)) : null,
});

if (MEDIA) {
  console.log(`starting media host (${MEDIA_BROWSERS} headless Chrome process(es), ~${Math.ceil(CALLS / MEDIA_BROWSERS)} calls each, page http://localhost:${MEDIA_PORT}) ...`);
  media = await startMediaHost(MEDIA_PORT, MEDIA_BROWSERS);
  process.on("exit", () => media?.kill());
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
await ensureAgents();
console.log("preparing agents...");
const setupSlot = makeLimiter(SETUP_PARALLEL);
await Promise.all(
  Array.from({ length: CALLS }, (_, i) =>
    setupSlot(async () => {
      try {
        agents.push(await startAgent(i));
        if (agents.length % 100 === 0) console.log(`  ${agents.length}/${CALLS} agents online`);
      } catch (e) {
        fail("agent_setup", e);
      }
    }),
  ),
);
agents.sort((a, b) => a.index - b.index);
console.log(`${agents.length}/${CALLS} agents online; starting calls`);

const t0 = performance.now();
runStart = t0;
let lastMedia = { at: performance.now(), out: 0, inb: 0 };
let lastProgress = "";
let lastProgressAt = performance.now();
const ticker = setInterval(async () => {
  let extra = "";
  if (media) {
    const m = await media.stats().catch(() => null);
    if (m) {
      const now = performance.now();
      const dt = (now - lastMedia.at) / 1000;
      extra = `  media: send ${m.sendConnected}, recv ${m.recvConnected} connected, out ${(((m.outboundBytes - lastMedia.out) * 8) / 1000 / dt).toFixed(0)} kbit/s, in ${(((m.inboundBytes - lastMedia.inb) * 8) / 1000 / dt).toFixed(0)} kbit/s`;
      lastMedia = { at: now, out: m.outboundBytes, inb: m.inboundBytes };
    }
    const sum = await media.summary().catch(() => null);
    if (sum) extra += `  sockets ${sum.socketsUp}/${sum.sessions} ${JSON.stringify(sum.byStatus).replaceAll('"', "")}`;
  }
  const progress = `${counters.ongoing}/${counters.ended}/${counters.failed}/${counters.agentFailed}/${stats.up}`;
  if (progress !== lastProgress) (lastProgress = progress, (lastProgressAt = performance.now()));
  else if (STALL_MS > 0 && performance.now() - lastProgressAt > STALL_MS + (stats.fullAtMs ? HOLD_MS : 0) && !stopping) {
    console.log(`\nno progress for ${STALL_MS / 1000}s (the server or the media path stopped responding). Aborting this run.`);
    void shutdown();
  }
  console.log(`  t+${Math.round((performance.now() - t0) / 1000)}s  started=${counters.started} ongoing=${counters.ongoing} ended=${counters.ended} failed=${counters.failed}${counters.agentFailed ? ` agentFailed=${counters.agentFailed}` : ""}${extra}`);
}, 5000);
const agentRuns = agents.map((a) => (MEDIA ? runAgentMedia(a) : runAgent(a)));
await Promise.all(Array.from({ length: CALLS }, (_, i) => (MEDIA ? runCallerMedia : runCaller)(i, CALLS > 1 ? (i / (CALLS - 1)) * RAMP_MS : 0)));
await Promise.race([Promise.allSettled(agentRuns), Bun.sleep(5000)]);
clearInterval(ticker);

for (const a of agents) {
  await api("agent_offline", "PUT", "/api/staff/me/availability", { token: a.token, body: { availability: "OFFLINE" } }).catch(() => undefined);
  a.socket.disconnect();
}
await sampler.stop();
let totalMedia = { outboundBytes: 0, inboundBytes: 0, inboundLost: 0, inboundPackets: 0, outboundPackets: 0, uplinkLost: 0 };
if (media) {
  totalMedia = { ...totalMedia, ...(await media.stats().catch(() => totalMedia)) };
  await media.close();
}

console.log(`\n=== results (${Math.round((performance.now() - t0) / 1000)}s) ===`);
console.log(`calls: started ${counters.started}, reached ONGOING ${counters.ongoing}, ended ${counters.ended}, failed ${counters.failed}`);
if (media) {
  const pct = (a: number, b: number) => ((100 * a) / Math.max(1, b)).toFixed(1);
  console.log(`loss split: uplink (this machine -> SFU, from the SFU's reports) ${pct(totalMedia.uplinkLost, totalMedia.outboundPackets)}% of ${totalMedia.outboundPackets} packets; downlink (SFU -> this machine) ${pct(totalMedia.inboundLost, totalMedia.inboundLost + totalMedia.inboundPackets)}% of ${totalMedia.inboundLost + totalMedia.inboundPackets}`);
  console.log(`media: ${((totalMedia.outboundBytes) / 1e6).toFixed(1)} MB sent, ${(totalMedia.inboundBytes / 1e6).toFixed(1)} MB received by the peers, ${totalMedia.inboundLost} of ${totalMedia.inboundLost + totalMedia.inboundPackets} audio packets lost (${((100 * totalMedia.inboundLost) / Math.max(1, totalMedia.inboundLost + totalMedia.inboundPackets)).toFixed(1)}%)`);
}
if (MEDIA) console.log(`agents: ${counters.agentFailed} failed; call end seen only by REST poll (browser socket missed call_state): ${counters.endSeenByPoll}`);
console.log(`concurrency: peak ${stats.peak}/${CALLS} calls up at the same time; ${stats.fullAtMs ? `all up after ${(stats.fullAtMs / 1000).toFixed(1)}s, then held ${HOLD_MS / 1000}s together` : "full concurrency was never reached"}`);
console.log("\nlatency (ms)".padEnd(28) + "n".padStart(6) + "p50".padStart(9) + "p95".padStart(9) + "max".padStart(9));
for (const [name, xs] of [...timings.entries()].sort()) {
  console.log(name.padEnd(28) + String(xs.length).padStart(6) + pct(xs, 50).toFixed(0).padStart(9) + pct(xs, 95).toFixed(0).padStart(9) + Math.max(...xs).toFixed(0).padStart(9));
}
for (const [name, xs] of Object.entries(sampler.series)) {
  console.log(`\n${name} process: cpu avg ${(xs.reduce((a, b) => a + b.cpu, 0) / xs.length).toFixed(0)}% peak ${Math.max(...xs.map((x) => x.cpu)).toFixed(0)}%, rss peak ${Math.max(...xs.map((x) => x.rssMb)).toFixed(0)} MB (start ${xs[0]!.rssMb.toFixed(0)} MB)`);
}
if (errors.size) {
  console.log("\nerrors:");
  for (const [k, n] of errors) console.log(`  ${n}x ${k}`);
}
process.exit(counters.failed || counters.agentFailed || errors.size ? 1 : 0);
