/// <reference lib="dom" />
// Runs inside headless Chromium for `bun run e2e:recording`: one side of a real call, the way the apps do it.
// Socket.IO call socket to the backend (/ws/signaling) + mediasoup-client with the fake microphone. The script
// drives it over CDP and reads back every server event it received.
import { Device } from "mediasoup-client";
import type { types } from "mediasoup-client";
import { io, type Socket } from "socket.io-client";

type Ack<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };
type Received = { event: string; data: unknown; at: number };

const SERVER_EVENTS = ["call_state", "consent_prompt", "consent_recorded", "recording_state", "producer_ready", "peer_connection", "queue_position"];

let socket: Socket | null = null;
let callUuid = "";
let device: Device | null = null;
let sendTransport: types.Transport | null = null;
let recvTransport: types.Transport | null = null;
let consuming = false;
const received: Received[] = [];

function emitAck<T>(event: string, payload: unknown = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!socket) return reject(new Error("join first"));
    socket.timeout(10_000).emit(event, payload, (err: Error | null, res: Ack<T>) => {
      if (err) return reject(new Error(`${event}: no ack`));
      if (res.ok) resolve(res.data);
      else reject(new Error(`${event}: ${res.error.code} ${res.error.message}`));
    });
  });
}

/** Consumes the other side's producer (again, after it renews). */
async function consumeOther(): Promise<boolean> {
  if (!device || !recvTransport || consuming) return false;
  consuming = true;
  try {
    const { consumer } = await emitAck<{ consumer: { id: string; producerId: string; kind: "audio"; rtpParameters: types.RtpParameters } | null }>(
      "consume",
      { transportId: recvTransport.id, rtpCapabilities: device.recvRtpCapabilities },
    );
    if (!consumer) return false;
    const c = await recvTransport.consume(consumer);
    await emitAck("resume_consumer", { consumerId: consumer.id });
    const audio = new Audio();
    audio.srcObject = new MediaStream([c.track]);
    await audio.play().catch(() => undefined);
    return true;
  } finally {
    consuming = false;
  }
}

const w = window as unknown as Record<string, unknown>;

/** Opens the call socket with the call token from REST. */
w.joinCall = async ({ backend, token, uuid }: { backend: string; token: string; uuid: string }) => {
  callUuid = uuid;
  const s = io(backend, { path: "/ws/signaling", auth: { token }, transports: ["websocket"], reconnection: false });
  socket = s;
  for (const event of SERVER_EVENTS) {
    s.on(event, (data: unknown) => {
      received.push({ event, data, at: Date.now() });
      if (event === "producer_ready") void consumeOther().catch(() => undefined);
    });
  }
  await new Promise<void>((resolve, reject) => {
    s.once("connect", () => resolve());
    s.once("connect_error", (err: Error & { data?: unknown }) => reject(new Error(`connect_error ${err.message} ${JSON.stringify(err.data ?? null)}`)));
  });
  return { ok: true };
};

/** get_rtp_capabilities → send transport + fake mic producer → recv transport + consumer. */
w.startMedia = async () => {
  const { rtpCapabilities } = await emitAck<{ rtpCapabilities: types.RtpCapabilities }>("get_rtp_capabilities");
  device = new Device();
  await device.load({ routerRtpCapabilities: rtpCapabilities });

  const sendParams = await emitAck<types.TransportOptions>("create_transport", { direction: "send" });
  const send = device.createSendTransport(sendParams);
  sendTransport = send;
  send.on("connect", ({ dtlsParameters }, ok, fail) => {
    emitAck("connect_transport", { transportId: send.id, dtlsParameters }).then(() => ok(), fail);
  });
  send.on("produce", ({ rtpParameters }, ok, fail) => {
    emitAck<{ producerId: string }>("produce", { transportId: send.id, rtpParameters }).then((r) => ok({ id: r.producerId }), fail);
  });
  send.on("connectionstatechange", (state) => {
    if (state === "connected") void emitAck("media_connected", { candidateType: "DIRECT" }).catch(() => undefined);
  });

  const recvParams = await emitAck<types.TransportOptions>("create_transport", { direction: "recv" });
  const recv = device.createRecvTransport(recvParams);
  recvTransport = recv;
  recv.on("connect", ({ dtlsParameters }, ok, fail) => {
    emitAck("connect_transport", { transportId: recv.id, dtlsParameters }).then(() => ok(), fail);
  });

  const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
  await send.produce({ track: mic.getAudioTracks()[0]! });
  // The other side may already be producing (no producer_ready will come for it).
  await consumeOther();
  return { ok: true };
};

/** "Tombol 1": answers the latest consent_prompt. */
w.sendConsent = async ({ decision }: { decision: "GIVEN" | "DECLINED" }) => {
  const prompt = [...received].reverse().find((r) => r.event === "consent_prompt")?.data as { textVersion: string; nonce: string } | undefined;
  if (!prompt) throw new Error("no consent_prompt received");
  return emitAck("consent", { callUuid, decision, textVersion: prompt.textVersion, nonce: prompt.nonce, deviceInfo: "e2e-chromium" });
};

w.received = () => received;

/** What this page's RTCPeerConnections really sent and received. */
w.mediaStats = async () => {
  const out = { inboundBytes: 0, outboundBytes: 0, send: sendTransport?.connectionState, recv: recvTransport?.connectionState };
  for (const t of [sendTransport, recvTransport]) {
    if (!t) continue;
    (await t.getStats()).forEach((s) => {
      if (s.type === "inbound-rtp" && s.kind === "audio") out.inboundBytes += s.bytesReceived ?? 0;
      if (s.type === "outbound-rtp" && s.kind === "audio") out.outboundBytes += s.bytesSent ?? 0;
    });
  }
  return out;
};

w.leave = () => {
  sendTransport?.close();
  recvTransport?.close();
  socket?.disconnect();
  return true;
};
