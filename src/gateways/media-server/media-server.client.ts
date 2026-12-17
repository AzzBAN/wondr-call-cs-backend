/**
 * Gateway to the SFU (sfu/, mediasoup), PRD §9.2. Use cases depend only on this interface; the HTTP
 * implementation is http-media-server.client.ts, wired in ./index.ts. Parameter blobs (RTP, DTLS, ICE)
 * are opaque to the backend: they travel between the browser and mediasoup unchanged.
 *
 * Call these OUTSIDE the CS database transaction.
 */
export type MediaRole = "CALLER" | "AGENT";
export type MediaPeer = { callUuid: string; role: MediaRole };

export interface MediaServerClient {
  /** Creates the room when missing (`created` = it did not exist). Returns the router's rtpCapabilities. */
  openRoom(callUuid: string): Promise<{ rtpCapabilities: unknown; created: boolean }>;
  /** Arms recording on the room (open it first). 409 = armed for another consent. Call OUTSIDE a transaction. */
  startRecording(callUuid: string, consentId: number): Promise<{ startedAt: Date; created: boolean }>;
  /** Stops recording; the SFU merges and delivers in the background. Idempotent, an unknown room is ignored. */
  stopRecording(callUuid: string): Promise<void>;
  closeRoom(callUuid: string): Promise<void>; // idempotent
  /** Pauses both peers' consumers so neither hears the other, even across reconnects. 404 when room missing. */
  holdRoom(callUuid: string): Promise<void>;
  /** Resumes consumers whose clients already asked for it. 404 when room missing. */
  resumeRoom(callUuid: string): Promise<void>;
  createTransport(peer: MediaPeer, direction: "send" | "recv"): Promise<TransportParams>; // replaces the peer's old one

  connectTransport(peer: MediaPeer, transportId: string, dtlsParameters: unknown): Promise<void>;
  restartIce(peer: MediaPeer, transportId: string): Promise<{ iceParameters: unknown }>;
  produce(peer: MediaPeer, transportId: string, rtpParameters: unknown): Promise<{ producerId: string }>;
  /** null while the other side is not producing yet. Consumers start paused. */
  consume(peer: MediaPeer, transportId: string, rtpCapabilities: unknown): Promise<ConsumerParams | null>;
  resumeConsumer(peer: MediaPeer, consumerId: string): Promise<void>;
  /** true while any of the peer's transports is ICE-connected; false when none, or room/peer unknown. */
  isPeerConnected(peer: MediaPeer): Promise<boolean>;
  ping(): Promise<void>;
}

export type TransportParams = { id: string; iceParameters: unknown; iceCandidates: unknown[]; dtlsParameters: unknown };
export type ConsumerParams = { id: string; producerId: string; kind: "audio"; rtpParameters: unknown };
