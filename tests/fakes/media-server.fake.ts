import type { ConsumerParams, MediaPeer, MediaServerClient, TransportParams } from "../../src/gateways/media-server/media-server.client";
import { AppError, conflict } from "../../src/shared/app-error";

/**
 * In-memory SFU control API: rooms and the consent each room records for. `calls` lists every request in order
 * ("open:<uuid>", "start:<uuid>:<consentId>", "stop:<uuid>", "close:<uuid>"). `failNext` makes the next call of
 * that operation throw SERVICE_UNAVAILABLE (`down` makes every call throw) (an SFU 5xx or timeout); `onStart` runs inside startRecording, so a test
 * can change the world between the SFU arm and the commit.
 */
export class FakeMediaServer implements MediaServerClient {
  readonly calls: string[] = [];
  /** Open rooms, with the consent id the room records for (null = not recording). */
  readonly rooms = new Map<string, number | null>();
  /** Rooms currently held on the SFU. */
  readonly heldRooms = new Set<string>();
  failNext: "open" | "start" | "stop" | "hold" | "resume" | null = null;
  onStart: ((callUuid: string, consentId: number) => void | Promise<void>) | null = null;
  onHold: ((callUuid: string) => void | Promise<void>) | null = null;
  onResume: ((callUuid: string) => void | Promise<void>) | null = null;
  now = () => new Date("2026-12-02T08:00:00Z");

  /** Every call fails (SFU down) until set back to false. */
  down = false;

  private maybeFail(op: "open" | "start" | "stop" | "hold" | "resume") {
    if (this.down) throw new AppError("SERVICE_UNAVAILABLE", "Media server is unavailable");
    if (this.failNext === op) {
      this.failNext = null;
      throw new AppError("SERVICE_UNAVAILABLE", "Media server is unavailable");
    }
  }

  async openRoom(callUuid: string) {
    this.calls.push(`open:${callUuid}`);
    this.maybeFail("open");
    const created = !this.rooms.has(callUuid);
    if (created) this.rooms.set(callUuid, null);
    return { rtpCapabilities: { codecs: [] }, created };
  }

  async startRecording(callUuid: string, consentId: number) {
    this.calls.push(`start:${callUuid}:${consentId}`);
    this.maybeFail("start");
    if (!this.rooms.has(callUuid)) throw new AppError("NOT_FOUND", "Room not found");
    const armed = this.rooms.get(callUuid);
    if (armed !== null && armed !== undefined && armed !== consentId) throw conflict("Armed for another consent");
    this.rooms.set(callUuid, consentId);
    await this.onStart?.(callUuid, consentId);
    return { startedAt: this.now(), created: armed === null };
  }

  async stopRecording(callUuid: string) {
    this.calls.push(`stop:${callUuid}`);
    this.maybeFail("stop");
    if (this.rooms.has(callUuid)) this.rooms.set(callUuid, null);
  }

  async closeRoom(callUuid: string) {
    this.calls.push(`close:${callUuid}`);
    this.rooms.delete(callUuid);
    this.heldRooms.delete(callUuid);
  }

  async holdRoom(callUuid: string) {
    this.calls.push(`hold:${callUuid}`);
    this.maybeFail("hold");
    if (!this.rooms.has(callUuid)) throw new AppError("NOT_FOUND", "Room not found");
    this.heldRooms.add(callUuid);
    await this.onHold?.(callUuid);
  }

  async resumeRoom(callUuid: string) {
    this.calls.push(`resume:${callUuid}`);
    this.maybeFail("resume");
    if (!this.rooms.has(callUuid)) throw new AppError("NOT_FOUND", "Room not found");
    this.heldRooms.delete(callUuid);
    await this.onResume?.(callUuid);
  }


  async createTransport(_peer: MediaPeer, _direction: "send" | "recv"): Promise<TransportParams> {
    return { id: "t1", iceParameters: {}, iceCandidates: [], dtlsParameters: {} };
  }
  async connectTransport() {}
  async restartIce() {
    return { iceParameters: {} };
  }
  async produce() {
    return { producerId: "p1" };
  }
  async consume(): Promise<ConsumerParams | null> {
    return null;
  }
  async resumeConsumer() {}
  async isPeerConnected() {
    return false;
  }
  async ping() {}
}
