/// <reference lib="dom" />
// Runs inside ONE headless Chromium for `load-calls.ts --media`: many call sessions side by side (every caller and every agent
// of the load test is one session). Each session is the real client stack: a Socket.IO call socket (/ws/signaling) plus
// mediasoup-client with WebRTC send + receive transports, sending a synthetic speech-like Opus stream. Chrome does the
// encryption, Opus encoding and RTP, so the SFU sees the same traffic as with real phones/browsers.
import { Device } from "mediasoup-client";
import type { types } from "mediasoup-client";
import { io, type Socket } from "socket.io-client";

type Ack<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

type Session = {
  sid: string;
  socket: Socket;
  uuid: string;
  status: string;
  waiters: (() => void)[];
  prompt: { textVersion: string; nonce: string } | null;
  device: Device | null;
  send: types.Transport | null;
  recv: types.Transport | null;
  consuming: boolean;
  consumed: boolean;
  tracks: MediaStreamTrack[];
};

const sessions = new Map<string, Session>();
const w = window as unknown as Record<string, unknown>;

// ---------------------------------------------------------------------------------------------- synthetic voice

let ctx: AudioContext | null = null;
let voice: MediaStreamAudioDestinationNode | null = null;

/** A looping buffer of voiced "syllables" (pitch-wobbling harmonics + breath noise) with pauses, so the Opus encoder works like on speech. */
function makeVoiceBuffer(audio: AudioContext): AudioBuffer {
  const sr = audio.sampleRate;
  const buffer = audio.createBuffer(1, sr * 8, sr);
  const data = buffer.getChannelData(0);
  let phase = 0;
  for (let i = 0; i < data.length; i++) {
    const t = i / sr;
    const syllable = Math.max(0, Math.sin(2 * Math.PI * 3.5 * t)) ** 2;
    const gate = Math.sin(2 * Math.PI * 0.35 * t) > -0.3 ? 1 : 0.03;
    phase += (2 * Math.PI * (115 + 35 * Math.sin(2 * Math.PI * 0.7 * t))) / sr;
    let voiced = 0;
    for (let k = 1; k <= 8; k++) voiced += Math.sin(k * phase) / k;
    data[i] = 0.35 * syllable * gate * (0.5 * voiced + 0.25 * (Math.random() * 2 - 1));
  }
  return buffer;
}

async function voiceTrack(): Promise<MediaStreamTrack> {
  if (!ctx || !voice) {
    ctx = new AudioContext({ sampleRate: 48000 });
    voice = ctx.createMediaStreamDestination();
    const source = ctx.createBufferSource();
    source.buffer = makeVoiceBuffer(ctx);
    source.loop = true;
    source.connect(voice);
    source.start();
  }
  if (ctx.state !== "running") await ctx.resume();
  return voice.stream.getAudioTracks()[0]!.clone();
}
w.voiceTrack = voiceTrack;

// ---------------------------------------------------------------------------------------------- helpers

function emitAck<T>(s: Session, event: string, payload: unknown = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    s.socket.timeout(15_000).emit(event, payload, (err: Error | null, res: Ack<T>) => {
      if (err) return reject(new Error(`${event}: no ack`));
      if (res.ok) resolve(res.data);
      else reject(new Error(`${event}: ${res.error.code}`));
    });
  });
}

function get(sid: string): Session {
  const s = sessions.get(sid);
  if (!s) throw new Error(`no session ${sid}`);
  return s;
}

function connected(t: types.Transport, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (t.connectionState === "connected") return resolve();
    const timer = setTimeout(() => reject(new Error(`media transport stuck in "${t.connectionState}" (is the SFU UDP port reachable?)`)), ms);
    t.on("connectionstatechange", (state) => {
      if (state === "connected") (clearTimeout(timer), resolve());
      else if (state === "failed") (clearTimeout(timer), reject(new Error("media transport failed (ICE/DTLS)")));
    });
  });
}

async function consumeOther(s: Session): Promise<void> {
  if (!s.device || !s.recv || s.consuming) return;
  s.consuming = true;
  try {
    const { consumer } = await emitAck<{ consumer: { id: string; producerId: string; kind: "audio"; rtpParameters: types.RtpParameters } | null }>(s, "consume", {
      transportId: s.recv.id,
      rtpCapabilities: s.device.recvRtpCapabilities,
    });
    if (!consumer) return;
    const c = await s.recv.consume(consumer);
    await emitAck(s, "resume_consumer", { consumerId: consumer.id });
    const audio = new Audio();
    audio.srcObject = new MediaStream([c.track]);
    await audio.play().catch(() => undefined);
    s.tracks.push(c.track);
    s.consumed = true;
  } finally {
    s.consuming = false;
  }
}

const FINISHED = ["ENDED", "FAILED", "CANCELLED", "MISSED"];

/**
 * The other side may produce later than we look (or a producer_ready lands while a consume is running): keep asking until it
 * works. Every ask is a DB lookup on the server, so back off (1 s .. 10 s, ~3 min in total) and stop once the call is over.
 */
async function keepConsuming(s: Session): Promise<void> {
  for (let i = 0, waited = 0; waited < 180_000 && sessions.get(s.sid) === s && !s.consumed && !FINISHED.includes(s.status); i++) {
    await consumeOther(s).catch(() => undefined);
    if (s.consumed) return;
    const delay = Math.min(10_000, 1000 * 2 ** Math.min(i, 4));
    await new Promise((r) => setTimeout(r, delay));
    waited += delay;
  }
}

// ---------------------------------------------------------------------------------------------- API (driven over CDP)

/** Opens the call socket with the call token. Listeners are attached before the first server event can arrive. */
w.join = async ({ sid, backend, token, uuid }: { sid: string; backend: string; token: string; uuid: string }) => {
  // A burst of handshakes can fail once ("websocket error"); retry a few times before giving up.
  for (let attempt = 1; ; attempt++) {
    try {
      await joinOnce({ sid, backend, token, uuid });
      return true;
    } catch (err) {
      const s = sessions.get(sid);
      s?.socket.close();
      sessions.delete(sid);
      if (attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 500 * attempt + Math.random() * 500));
    }
  }
};

async function joinOnce({ sid, backend, token, uuid }: { sid: string; backend: string; token: string; uuid: string }): Promise<void> {
  // timeout: Chrome queues WebSocket handshakes to the same server address, so with many sessions a connect can wait far longer than the 20 s default.
  const socket = io(backend, { path: "/ws/signaling", auth: { token }, transports: ["websocket"], reconnection: false, timeout: 120_000 });
  const s: Session = { sid, socket, uuid, status: "", waiters: [], prompt: null, device: null, send: null, recv: null, consuming: false, consumed: false, tracks: [] };
  sessions.set(sid, s);
  socket.on("call_state", (d: { status: string }) => {
    s.status = d.status;
    for (const fn of s.waiters.splice(0)) fn();
  });
  socket.on("consent_prompt", (d: { textVersion: string; nonce: string }) => {
    s.prompt = d;
    for (const fn of s.waiters.splice(0)) fn();
  });
  socket.on("producer_ready", () => void consumeOther(s).catch(() => undefined));
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("connect_error", (err: Error & { data?: unknown }) => reject(new Error(`connect_error ${err.message} ${JSON.stringify(err.data ?? null)}`)));
  });
}

/** Resolves with the call status once it is one of `any` (also right away when it already is). */
w.waitStatus = ({ sid, any, timeoutMs }: { sid: string; any: string[]; timeoutMs: number }) => {
  const s = get(sid);
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: call stuck in ${s.status || "?"}`)), timeoutMs);
    const check = () => (any.includes(s.status) ? (clearTimeout(timer), resolve(s.status)) : void s.waiters.push(check));
    check();
  });
};

/** Button-1 consent: waits for the prompt, then answers it. */
w.consent = async ({ sid, decision }: { sid: string; decision: "GIVEN" | "DECLINED" }) => {
  const s = get(sid);
  if (!s.prompt) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout: no consent_prompt")), 15_000);
      const check = () => (s.prompt ? (clearTimeout(timer), resolve()) : void s.waiters.push(check));
      check();
    });
  }
  const p = s.prompt!;
  await emitAck(s, "consent", { callUuid: s.uuid, decision, textVersion: p.textVersion, nonce: p.nonce, deviceInfo: "load-test" });
  return true;
};

/** get_rtp_capabilities -> send + recv transports -> synthetic voice producer -> consume the other side. Resolves when the send transport is connected (real DTLS + ICE over UDP). */
w.startMedia = async ({ sid }: { sid: string }) => {
  const s = get(sid);
  const { rtpCapabilities } = await emitAck<{ rtpCapabilities: types.RtpCapabilities }>(s, "get_rtp_capabilities");
  const device = new Device();
  await device.load({ routerRtpCapabilities: rtpCapabilities });
  s.device = device;

  const sendParams = await emitAck<types.TransportOptions>(s, "create_transport", { direction: "send" });
  const send = device.createSendTransport(sendParams);
  s.send = send;
  send.on("connect", ({ dtlsParameters }, ok, fail) => {
    emitAck(s, "connect_transport", { transportId: send.id, dtlsParameters }).then(() => ok(), fail);
  });
  send.on("produce", ({ rtpParameters }, ok, fail) => {
    emitAck<{ producerId: string }>(s, "produce", { transportId: send.id, rtpParameters }).then((r) => ok({ id: r.producerId }), fail);
  });
  send.on("connectionstatechange", (state) => {
    if (state === "connected") void emitAck(s, "media_connected", { candidateType: "DIRECT" }).catch(() => undefined);
  });

  const recvParams = await emitAck<types.TransportOptions>(s, "create_transport", { direction: "recv" });
  const recv = device.createRecvTransport(recvParams);
  s.recv = recv;
  recv.on("connect", ({ dtlsParameters }, ok, fail) => {
    emitAck(s, "connect_transport", { transportId: recv.id, dtlsParameters }).then(() => ok(), fail);
  });

  const track = await voiceTrack();
  s.tracks.push(track);
  await send.produce({ track });
  await connected(send, 40_000);
  void keepConsuming(s);
  return true;
};

type Totals = { outboundBytes: number; inboundBytes: number; inboundLost: number; inboundPackets: number; outboundPackets: number; uplinkLost: number };
const retired: Totals = { outboundBytes: 0, inboundBytes: 0, inboundLost: 0, inboundPackets: 0, outboundPackets: 0, uplinkLost: 0 };

async function addTransportStats(into: Totals, s: Session): Promise<void> {
  for (const t of [s.send, s.recv]) {
    if (!t || t.closed) continue;
    (await t.getStats()).forEach((r: any) => {
      if (r.type === "outbound-rtp" && r.kind === "audio") {
        into.outboundBytes += r.bytesSent ?? 0;
        into.outboundPackets += r.packetsSent ?? 0;
      }
      // The SFU's own report about what it received from us: loss on the uplink (laptop -> SFU).
      if (r.type === "remote-inbound-rtp" && r.kind === "audio") into.uplinkLost += Math.max(0, r.packetsLost ?? 0);
      if (r.type === "inbound-rtp" && r.kind === "audio") {
        into.inboundBytes += r.bytesReceived ?? 0;
        into.inboundPackets += r.packetsReceived ?? 0;
        into.inboundLost += r.packetsLost ?? 0;
      }
    });
  }
}

/** Totals over every session so far (closed ones included): connected transports and the audio bytes that really moved. */
w.stats = async () => {
  const out = { sessions: sessions.size, sendConnected: 0, recvConnected: 0, ...retired };
  for (const s of sessions.values()) {
    if (s.send?.connectionState === "connected") out.sendConnected++;
    if (s.recv?.connectionState === "connected") out.recvConnected++;
    await addTransportStats(out, s);
  }
  return out;
};

/** For diagnosing a stuck run: sessions by call status, and how many sockets are still connected. */
w.sessionSummary = () => {
  const byStatus: Record<string, number> = {};
  let socketsUp = 0;
  for (const s of sessions.values()) {
    byStatus[s.status || "?"] = (byStatus[s.status || "?"] ?? 0) + 1;
    if (s.socket.connected) socketsUp++;
  }
  return { sessions: sessions.size, socketsUp, byStatus };
};

w.leave = async ({ sid }: { sid: string }) => {
  const s = sessions.get(sid);
  if (!s) return false;
  await addTransportStats(retired, s).catch(() => undefined);
  for (const t of s.tracks) t.stop();
  s.send?.close();
  s.recv?.close();
  s.socket.disconnect();
  sessions.delete(sid);
  return true;
};
