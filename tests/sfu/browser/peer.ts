/// <reference lib="dom" />
// Runs inside headless Chromium: a minimal softphone built on mediasoup-client, the same library the
// real client uses. The test drives it over CDP; signaling goes through the test server's /api proxy.
import { Device } from "mediasoup-client";
import type { types } from "mediasoup-client";

type Params = { room: string; role: "CALLER" | "AGENT" };

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}

let device: Device | null = null;
let recvTransport: types.Transport | null = null;
let sendTransport: types.Transport | null = null;
let inbound: MediaStreamTrack | null = null;

const w = window as unknown as Record<string, unknown>;

w.startPeer = async ({ room, role }: Params) => {
  const peerPath = `/rooms/${room}/peers/${role}`;
  const { rtpCapabilities } = await api("PUT", `/rooms/${room}`);
  device = new Device();
  await device.load({ routerRtpCapabilities: rtpCapabilities });

  // Send side: fake microphone -> SFU.
  const sendParams = await api("POST", `${peerPath}/transports`, { direction: "send" });
  const send = device.createSendTransport(sendParams);
  sendTransport = send;
  send.on("connect", ({ dtlsParameters }, ok, fail) => {
    api("POST", `${peerPath}/transports/${send.id}/connect`, { dtlsParameters }).then(() => ok(), fail);
  });
  send.on("produce", ({ rtpParameters }, ok, fail) => {
    api("POST", `${peerPath}/transports/${send.id}/produce`, { rtpParameters }).then((r) => ok({ id: r.producerId }), fail);
  });
  const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
  await send.produce({ track: mic.getAudioTracks()[0]! });

  // Receive side.
  const recvParams = await api("POST", `${peerPath}/transports`, { direction: "recv" });
  const recv = device.createRecvTransport(recvParams);
  recvTransport = recv;
  recv.on("connect", ({ dtlsParameters }, ok, fail) => {
    api("POST", `${peerPath}/transports/${recv.id}/connect`, { dtlsParameters }).then(() => ok(), fail);
  });
  return { ok: true, send: send.id, recv: recv.id };
};

/**
 * Reconnect path: a new send transport replaces the old one (the SFU closes the old producer with it) and the
 * same microphone track is produced again. With recording armed, the new producer starts a new segment.
 */
w.renewSend = async ({ room, role }: Params) => {
  if (!device || !sendTransport) throw new Error("startPeer first");
  const peerPath = `/rooms/${room}/peers/${role}`;
  const old = sendTransport;
  const sendParams = await api("POST", `${peerPath}/transports`, { direction: "send" });
  const send = device.createSendTransport(sendParams);
  send.on("connect", ({ dtlsParameters }, ok, fail) => {
    api("POST", `${peerPath}/transports/${send.id}/connect`, { dtlsParameters }).then(() => ok(), fail);
  });
  send.on("produce", ({ rtpParameters }, ok, fail) => {
    api("POST", `${peerPath}/transports/${send.id}/produce`, { rtpParameters }).then((r) => ok({ id: r.producerId }), fail);
  });
  old.close();
  sendTransport = send;
  const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
  const producer = await send.produce({ track: mic.getAudioTracks()[0]! });
  return { ok: true, send: send.id, producerId: producer.id };
};

/** Polls until the other peer produces, then consumes and resumes (what signaling will do on the real call). */
w.consumeFromOther = async ({ room, role, transportId, timeoutMs }: Params & { transportId: string; timeoutMs: number }) => {
  const peerPath = `/rooms/${room}/peers/${role}`;
  if (!device || !recvTransport) throw new Error("startPeer first");
  const recv = recvTransport;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { consumer } = await api("POST", `${peerPath}/transports/${transportId}/consume`, {
      rtpCapabilities: device.recvRtpCapabilities,
    });
    if (consumer) {
      const c = await recv.consume({ id: consumer.id, producerId: consumer.producerId, kind: "audio", rtpParameters: consumer.rtpParameters });
      await api("POST", `${peerPath}/consumers/${consumer.id}/resume`);
      inbound = c.track;
      const audio = new Audio();
      audio.srcObject = new MediaStream([c.track]);
      await audio.play().catch(() => undefined);
      return { consumerId: consumer.id };
    }
    if (Date.now() > deadline) throw new Error("other side never produced");
    await new Promise((r) => setTimeout(r, 50));
  }
};

/** Browser-side proof: what the RTCPeerConnections of this page really sent and received. */
w.mediaStats = async () => {
  const out = { inboundBytes: 0, inboundPackets: 0, inboundEnergy: 0, outboundBytes: 0, outboundPackets: 0, track: inbound?.readyState ?? null, send: sendTransport?.connectionState, recv: recvTransport?.connectionState };
  for (const t of [sendTransport, recvTransport]) {
    if (!t) continue;
    (await t.getStats()).forEach((s) => {
      if (s.type === "inbound-rtp" && s.kind === "audio") {
        out.inboundBytes += s.bytesReceived ?? 0;
        out.inboundPackets += s.packetsReceived ?? 0;
        out.inboundEnergy += s.totalAudioEnergy ?? 0;
      }
      if (s.type === "outbound-rtp" && s.kind === "audio") {
        out.outboundBytes += s.bytesSent ?? 0;
        out.outboundPackets += s.packetsSent ?? 0;
      }
    });
  }
  return out;
};
