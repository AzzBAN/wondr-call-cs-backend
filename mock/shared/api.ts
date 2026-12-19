// Shared browser helpers for mock/client and mock/agent: REST client, Socket.IO ack wrapper,
// and real WebRTC voice engine (mediasoup-client + socket.io-client + live VU meters + stats).
import { Device } from "mediasoup-client";
import type { Consumer, Producer, RtpCapabilities, Transport, TransportOptions } from "mediasoup-client/types";
import { io, type Socket } from "socket.io-client";

export type SignalingAck<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

export type RealtimeSession = {
  callToken: string;
  expiresAt: string;
  signalingPath: string;
  iceServers: RTCIceServer[];
  iceExpiresAt: string;
  reconnect: { graceSec: number; retryDelaysMs: number[] };
};

export type VoiceStats = {
  candidateType: "DIRECT" | "RELAY";
  rawLocalType: string;
  relayProtocol: string | null;
  sendState: string;
  recvState: string;
  outPackets: number;
  outBytes: number;
  inPackets: number;
  inBytes: number;
  rttMs: number | null;
};

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el as T;
}

export function escapeHtml(text: unknown): string {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString([], { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString([], { year: "numeric", month: "short", day: "2-digit" });
}

export function fmtDuration(sec: number | null | undefined): string {
  if (sec == null || sec < 0) return "00:00";
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

export async function apiFetch<T = any>(
  url: string,
  opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!res.ok) {
    const code = parsed?.error?.code ?? `HTTP_${res.status}`;
    const msg = parsed?.error?.message ?? parsed?.message ?? `Request failed (${res.status})`;
    const details = parsed?.error?.details;
    const err = Object.assign(new Error(`${code}: ${msg}`), { status: res.status, code, details });
    throw err;
  }
  return parsed as T;
}

export function emitAck<T = any>(socket: Socket, event: string, payload?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const cb = (res: SignalingAck<T>) => {
      if (res.ok) resolve(res.data);
      else reject(Object.assign(new Error(`${res.error.code}: ${res.error.message}`), { code: res.error.code }));
    };
    if (payload === undefined) socket.emit(event, cb);
    else socket.emit(event, payload, cb);
  });
}

/** IDLE: no call media · REQUESTING: the browser's mic prompt is open · ACTIVE: producing · BLOCKED: refused or no mic. */
export type MicState = "IDLE" | "REQUESTING" | "ACTIVE" | "BLOCKED";

export type VoiceEngineCallbacks = {
  onLog: (message: string, detail?: unknown) => void;
  onStats?: (stats: VoiceStats) => void;
  onLevels?: (localPct: number, remotePct: number) => void;
  onMediaState?: (state: "IDLE" | "CONNECTING" | "CONNECTED" | "RECONNECTING") => void;
  onMicState?: (state: MicState) => void;
};

/** The microphone could not be captured (prompt dismissed or denied, no device). The call still hears the other side. */
export class MicrophoneError extends Error {
  constructor(readonly reason: string, options?: { cause?: unknown }) {
    super(`Microphone unavailable (${reason})`, options);
    this.name = "MicrophoneError";
  }
}

/**
 * Full WebRTC voice leg talking to CS Backend `/ws/signaling` -> mediasoup SFU (+ optional coturn relay).
 * Supports real microphone capture, echo cancellation, live audio VU meters, Mute/Unmute, and ICE restart.
 */
export class VoiceEngine {
  socket: Socket | null = null;
  private device: Device | null = null;
  private sendTransport: Transport | null = null;
  private recvTransport: Transport | null = null;
  private producer: Producer | null = null;
  private consumer: Consumer | null = null;
  private localStream: MediaStream | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private audioCtx: AudioContext | null = null;
  private remoteAnalyser: AnalyserNode | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private consuming = false;
  /** The other side produced again (e.g. refreshed its page) since our consumer was made: replace it. */
  private peerProducerRenewed = false;
  private mediaStarted = false;
  /** The pending mic prompt + produce, shared by concurrent `enableMicrophone` calls. */
  private micRequest: Promise<void> | null = null;
  private permissionWatched = false;
  private holdMuted = false;
  muted = false;

  constructor(private readonly cb: VoiceEngineCallbacks) {}

  async connectCallSocket(backendUrl: string, session: RealtimeSession, attachListeners: (s: Socket) => void): Promise<Socket> {
    this.stopAll();
    const s = io(backendUrl.replace(/\/+$/, ""), {
      path: session.signalingPath || "/ws/signaling",
      auth: { token: session.callToken },
      transports: ["websocket"],
    });
    this.socket = s;

    s.on("connect", () => this.cb.onLog("Call socket connected", { socketId: s.id }));
    s.on("connect_error", (err: Error & { data?: unknown }) =>
      this.cb.onLog("Call socket connect_error", { message: err.message, data: err.data }),
    );
    s.on("disconnect", (reason) => this.cb.onLog("Call socket disconnected", { reason }));
    s.on("producer_ready", (p) => {
      this.cb.onLog("Event: producer_ready", p);
      void this.onPeerProduced();
    });
    s.on("peer_connection", (p) => this.cb.onLog("Event: peer_connection", p));
    attachListeners(s);

    await new Promise<void>((resolve, reject) => {
      s.once("connect", () => resolve());
      s.once("connect_error", (err) => reject(err));
    });
    return s;
  }

  async startMedia(session: RealtimeSession, iceTransportPolicy: RTCIceTransportPolicy): Promise<void> {
    if (this.mediaStarted || !this.socket) return;
    this.mediaStarted = true;
    const s = this.socket;
    this.cb.onMediaState?.("CONNECTING");
    this.cb.onLog("Negotiating WebRTC audio with SFU", { iceTransportPolicy, turnCount: session.iceServers.length });

    try {
      const { rtpCapabilities } = await emitAck<{ rtpCapabilities: RtpCapabilities }>(s, "get_rtp_capabilities", {});
      const device = new Device();
      await device.load({ routerRtpCapabilities: rtpCapabilities });
      this.device = device;

      const sendParams = await emitAck<TransportOptions>(s, "create_transport", { direction: "send" });
      const sendT = device.createSendTransport({ ...sendParams, iceServers: session.iceServers, iceTransportPolicy });
      this.sendTransport = sendT;

      sendT.on("connect", ({ dtlsParameters }, callback, errback) => {
        emitAck(s, "connect_transport", { transportId: sendT.id, dtlsParameters }).then(() => callback(), errback);
      });
      sendT.on("produce", ({ rtpParameters }, callback, errback) => {
        emitAck<{ producerId: string }>(s, "produce", { transportId: sendT.id, rtpParameters }).then(
          ({ producerId }) => callback({ id: producerId }),
          errback,
        );
      });
      sendT.on("connectionstatechange", (state) => {
        this.cb.onLog("Send transport", { state });
        if (state === "connected") {
          this.cb.onMediaState?.("CONNECTED");
          void this.reportCandidateType();
        } else if (state === "disconnected" || state === "failed") {
          this.cb.onMediaState?.("RECONNECTING");
          void emitAck(s, "media_disconnected", {}).catch(() => undefined);
        }
      });

      const recvParams = await emitAck<TransportOptions>(s, "create_transport", { direction: "recv" });
      const recvT = device.createRecvTransport({ ...recvParams, iceServers: session.iceServers, iceTransportPolicy });
      this.recvTransport = recvT;

      recvT.on("connect", ({ dtlsParameters }, callback, errback) => {
        emitAck(s, "connect_transport", { transportId: recvT.id, dtlsParameters }).then(() => callback(), errback);
      });
      recvT.on("connectionstatechange", (state) => {
        this.cb.onLog("Recv transport", { state });
        // Listening only (mic not granted yet): the recv leg alone carries the call's audio.
        if (state === "connected" && this.sendTransport?.connectionState !== "connected") {
          this.cb.onMediaState?.("CONNECTED");
          void this.reportCandidateType();
        }
      });

      // Listen before asking for the mic: the other side is heard while the prompt is open, and after it was refused.
      await this.tryConsume();
      this.startStatsLoop();
    } catch (err) {
      this.releaseMedia();
      throw err;
    }
    try {
      await this.enableMicrophone();
    } catch (err) {
      // A refused mic keeps the call listening; any other failure (e.g. the SFU rejected `produce`) starts over cleanly.
      if (!(err instanceof MicrophoneError)) this.releaseMedia();
      throw err;
    }
  }

  /** True once our microphone is captured and sent to the SFU. */
  get microphoneActive(): boolean {
    return this.producer !== null;
  }

  /**
   * Captures the mic and produces it on the existing send transport. Safe to call again after the prompt was dismissed
   * or denied (a button, or the permission turning `granted`). It never rebuilds the transports: on the SFU that would
   * close our consumer and leave this side silent. Throws `MicrophoneError` when the browser refuses the mic.
   */
  enableMicrophone(): Promise<void> {
    if (!this.sendTransport || this.producer) return Promise.resolve();
    this.micRequest ??= this.captureAndProduce().finally(() => {
      this.micRequest = null;
    });
    return this.micRequest;
  }

  private async captureAndProduce(): Promise<void> {
    const sendT = this.sendTransport!;
    this.cb.onMicState?.("REQUESTING");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      const reason = err instanceof Error ? err.name || err.message : String(err);
      if (this.sendTransport === sendT) {
        this.cb.onMicState?.("BLOCKED");
        this.cb.onLog("Microphone unavailable: still listening. Allow the mic to talk", { reason });
        this.watchMicPermission();
      }
      throw new MicrophoneError(reason, { cause: err });
    }
    // The call ended or media restarted while the prompt was open.
    if (this.sendTransport !== sendT || sendT.closed) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    let producer: Producer;
    try {
      const track = stream.getAudioTracks()[0]!;
      producer = await sendT.produce({ track });
      this.cb.onLog("Microphone active", { device: track.label || "Default Mic" });
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      this.cb.onMicState?.("BLOCKED");
      throw err;
    }
    this.localStream = stream;
    this.producer = producer;
    this.muted = false;
    if (this.holdMuted) producer.pause();
    this.cb.onMicState?.("ACTIVE");

    this.startMeters();
    // The other side was consumed before the mic was live, so its play() may have run without a fresh user gesture or
    // active capture, which Safari/iOS block (tapping "Allow" in the prompt is not a page click). Capture is live now,
    // which permits playback: start it again, and hook up the remote meter skipped while no AudioContext existed.
    if (this.audioEl && this.consumer) {
      if (this.audioEl.paused) {
        await this.audioEl.play().then(
          () => this.cb.onLog("Remote peer audio playing after mic permission"),
          (err) => this.cb.onLog("Remote audio still blocked: click anywhere on the page to hear the other side", String(err)),
        );
      }
      if (!this.remoteAnalyser) this.attachRemoteMeter(new MediaStream([this.consumer.track]));
    }
  }

  /** After a refused prompt, the user may allow the mic from the address bar: enable it then, without a click. */
  private watchMicPermission(): void {
    if (this.permissionWatched || !navigator.permissions?.query) return;
    this.permissionWatched = true;
    navigator.permissions.query({ name: "microphone" as PermissionName }).then(
      (status) => {
        status.onchange = () => {
          if (status.state !== "granted" || !this.mediaStarted || this.producer) return;
          this.cb.onLog("Microphone permission granted: enabling the mic");
          void this.enableMicrophone().catch((err) => this.cb.onLog("Enabling the mic failed", String(err)));
        };
      },
      () => {
        this.permissionWatched = false; // e.g. Firefox before 131: no "microphone" permission name.
      },
    );
  }

  /**
   * `producer_ready`: the other side has a (new) producer. When it reconnected, the SFU already closed our consumer of
   * its old producer, but our client-side consumer object is still set and would block `tryConsume`, leaving this
   * side silent. Mark it stale and consume again (after any consume already in flight).
   */
  async onPeerProduced(): Promise<void> {
    this.peerProducerRenewed = true;
    await this.tryConsume();
  }

  /** Closes our consumer and its <audio> element (the SFU side is replaced by the next `consume`). */
  private dropConsumer(): void {
    this.consumer?.close();
    this.audioEl?.remove();
    this.consumer = null;
    this.audioEl = null;
    this.remoteAnalyser = null;
  }

  async tryConsume(): Promise<void> {
    const { socket, recvTransport: recvT, device } = this;
    if (!socket || !recvT || !device || this.consuming) return;
    if (this.consumer && !this.peerProducerRenewed) return;
    this.consuming = true;
    this.peerProducerRenewed = false;
    this.dropConsumer();
    try {
      const { consumer: params } = await emitAck<{
        consumer: { id: string; producerId: string; kind: "audio"; rtpParameters: any } | null;
      }>(socket, "consume", {
        transportId: recvT.id,
        rtpCapabilities: device.rtpCapabilities,
      });
      if (!params) {
        this.cb.onLog("Waiting for other side to produce audio...");
        return;
      }
      if (this.recvTransport !== recvT) return; // media was released or restarted meanwhile
      const consumer = await recvT.consume(params);
      this.consumer = consumer;

      const remoteStream = new MediaStream([consumer.track]);
      const audio = document.createElement("audio");
      audio.autoplay = true;
      audio.srcObject = remoteStream;
      document.body.appendChild(audio);
      this.audioEl = audio;
      await audio.play().catch((err) => {
        // Typical right after a reload that resumed the call: no click on the page yet, so autoplay is blocked.
        this.cb.onLog("Browser blocked audio autoplay: click anywhere on the page to hear the other side", String(err));
        const retry = () => {
          if (this.audioEl === audio) void audio.play().catch(() => undefined);
        };
        document.addEventListener("pointerdown", retry, { once: true });
        document.addEventListener("keydown", retry, { once: true });
      });

      await emitAck(socket, "resume_consumer", { consumerId: consumer.id });
      this.cb.onLog("Remote peer audio playing!");
      this.attachRemoteMeter(remoteStream);
    } finally {
      if (this.recvTransport === recvT) {
        this.consuming = false;
        // producer_ready arrived while this consume was in flight: it may have consumed the old producer.
        if (this.peerProducerRenewed) void this.tryConsume();
      }
    }
  }

  async restartIce(): Promise<void> {
    if (!this.socket) return;
    for (const [label, t] of [
      ["send", this.sendTransport],
      ["recv", this.recvTransport],
    ] as const) {
      if (!t) continue;
      const { iceParameters } = await emitAck<{ iceParameters: any }>(this.socket, "restart_ice", { transportId: t.id });
      await t.restartIce({ iceParameters });
      this.cb.onLog(`ICE restarted (${label})`);
    }
    await this.reportCandidateType();
  }

  toggleMute(): boolean {
    if (!this.producer) return false;
    this.muted = !this.muted;
    if (this.muted || this.holdMuted) this.producer.pause();
    else this.producer.resume();
    this.cb.onLog(this.muted ? "Microphone muted" : "Microphone unmuted");
    return this.muted;
  }

  /** Caller hold rule: pause local mic producer while held; resume on unhold only if user did not mute. */
  setHoldMuted(held: boolean): void {
    this.holdMuted = held;
    if (!this.producer) return;
    if (held) this.producer.pause();
    else if (!this.muted) this.producer.resume();
  }

  private async detectCandidate(): Promise<{ candidateType: "DIRECT" | "RELAY"; rawLocalType: string; relayProtocol: string | null; rttMs: number | null }> {
    // The send leg normally; the recv leg while listening only (no mic yet).
    const transport = this.sendTransport?.connectionState === "connected" ? this.sendTransport : (this.recvTransport ?? this.sendTransport);
    if (!transport) return { candidateType: "DIRECT", rawLocalType: "—", relayProtocol: null, rttMs: null };
    const stats = await transport.getStats();
    let selectedPairId: string | null = null;
    const pairs = new Map<string, any>();
    const locals = new Map<string, any>();
    stats.forEach((r: any) => {
      if (r.type === "transport" && r.selectedCandidatePairId) selectedPairId = r.selectedCandidatePairId;
      if (r.type === "candidate-pair") pairs.set(r.id, r);
      if (r.type === "local-candidate") locals.set(r.id, r);
    });
    let pair = selectedPairId ? pairs.get(selectedPairId) : null;
    if (!pair) {
      for (const p of pairs.values()) {
        if (p.nominated || p.state === "succeeded") {
          pair = p;
          break;
        }
      }
    }
    const local = pair ? locals.get(pair.localCandidateId) : null;
    const rawLocalType = local?.candidateType ?? "—";
    const relayProtocol = local?.relayProtocol ?? null;
    const candidateType = rawLocalType === "relay" || Boolean(relayProtocol) ? "RELAY" : "DIRECT";
    const rttMs = typeof pair?.currentRoundTripTime === "number" ? Math.round(pair.currentRoundTripTime * 1000) : null;
    return { candidateType, rawLocalType, relayProtocol, rttMs };
  }

  private async reportCandidateType(): Promise<void> {
    if (!this.socket) return;
    const det = await this.detectCandidate();
    await emitAck(this.socket, "media_connected", { candidateType: det.candidateType }).catch(() => undefined);
    this.cb.onLog("Sent media_connected", det);
  }

  private startMeters(): void {
    if (!this.localStream) return;
    const ctx = new AudioContext();
    this.audioCtx = ctx;
    const src = ctx.createMediaStreamSource(this.localStream);
    const localAnalyser = ctx.createAnalyser();
    localAnalyser.fftSize = 256;
    src.connect(localAnalyser);
    const buf = new Uint8Array(localAnalyser.frequencyBinCount);

    this.meterTimer = setInterval(() => {
      localAnalyser.getByteTimeDomainData(buf);
      let lp = 0;
      for (let i = 0; i < buf.length; i++) lp = Math.max(lp, Math.abs(buf[i]! - 128) / 128);
      let rp = 0;
      if (this.remoteAnalyser) {
        this.remoteAnalyser.getByteTimeDomainData(buf);
        for (let i = 0; i < buf.length; i++) rp = Math.max(rp, Math.abs(buf[i]! - 128) / 128);
      }
      this.cb.onLevels?.(Math.min(100, Math.round(lp * 220)), Math.min(100, Math.round(rp * 220)));
    }, 60);
  }

  private attachRemoteMeter(stream: MediaStream): void {
    if (!this.audioCtx) return;
    const src = this.audioCtx.createMediaStreamSource(stream);
    const analyser = this.audioCtx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);
    this.remoteAnalyser = analyser;
  }

  private startStatsLoop(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = setInterval(async () => {
      if (!this.sendTransport && !this.recvTransport) return;
      let outPackets = 0;
      let outBytes = 0;
      let inPackets = 0;
      let inBytes = 0;
      if (this.sendTransport) {
        (await this.sendTransport.getStats()).forEach((r: any) => {
          if (r.type === "outbound-rtp" && r.kind === "audio") {
            outPackets += r.packetsSent ?? 0;
            outBytes += r.bytesSent ?? 0;
          }
        });
      }
      if (this.recvTransport) {
        (await this.recvTransport.getStats()).forEach((r: any) => {
          if (r.type === "inbound-rtp" && r.kind === "audio") {
            inPackets += r.packetsReceived ?? 0;
            inBytes += r.bytesReceived ?? 0;
          }
        });
      }
      const det = await this.detectCandidate();
      this.cb.onStats?.({
        candidateType: det.candidateType,
        rawLocalType: det.rawLocalType,
        relayProtocol: det.relayProtocol,
        sendState: this.sendTransport?.connectionState ?? "—",
        recvState: this.recvTransport?.connectionState ?? "—",
        outPackets,
        outBytes,
        inPackets,
        inBytes,
        rttMs: det.rttMs,
      });
    }, 1000);
  }

  /** Ends the call socket and all media. */
  stopAll(): void {
    this.releaseMedia();
    this.socket?.disconnect();
    this.socket = null;
  }

  /** Closes all media (transports, producer, consumer, mic, meters) but keeps the call socket, so `startMedia` can run again. */
  private releaseMedia(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.meterTimer) clearInterval(this.meterTimer);
    this.statsTimer = this.meterTimer = null;
    this.remoteAnalyser = null;
    this.consumer?.close();
    this.producer?.close();
    this.sendTransport?.close();
    this.recvTransport?.close();
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.audioEl?.remove();
    void this.audioCtx?.close().catch(() => undefined);
    this.device = this.sendTransport = this.recvTransport = this.producer = this.consumer = this.localStream = this.audioEl = this.audioCtx = null;
    this.consuming = false;
    this.peerProducerRenewed = false;
    this.mediaStarted = false;
    this.micRequest = null;
    this.holdMuted = false;
    this.muted = false;
    this.cb.onLevels?.(0, 0);
    this.cb.onMediaState?.("IDLE");
    this.cb.onMicState?.("IDLE");
  }
}

/**
 * Local client-side hold music loop (royalty-free synthesized chime played through the browser's audio output).
 * Never transmitted over WebRTC, never reaches the recording, works offline/on bad networks.
 */
export class HoldMusicPlayer {
  private ctx: AudioContext | null = null;
  private src: AudioBufferSourceNode | null = null;

  start(): void {
    if (this.ctx) return;
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    try {
      const ctx = new AudioCtx();
      const notes = [261.63, 329.63, 392.0, 523.25, 440.0, 392.0, 329.63, 293.66];
      const noteSec = 0.5;
      const totalSec = notes.length * noteSec;
      const buf = ctx.createBuffer(1, Math.round(ctx.sampleRate * totalSec), ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < data.length; i++) {
        const t = i / ctx.sampleRate;
        const idx = Math.min(notes.length - 1, Math.floor(t / noteSec));
        const elapsed = t - idx * noteSec;
        const env = Math.max(0, Math.min(elapsed / 0.03, (noteSec - elapsed) / 0.14, 1));
        data[i] = 0.1 * env * Math.sin(2 * Math.PI * notes[idx]! * elapsed);
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      src.connect(ctx.destination);
      src.start();
      void ctx.resume().catch(() => undefined);
      this.ctx = ctx;
      this.src = src;
    } catch {
      this.stop();
    }
  }

  stop(): void {
    try {
      this.src?.stop();
    } catch {
      // already stopped
    }
    this.src = null;
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}

