// mediasoup rooms for the SFU. No HTTP here: app.ts calls this, tests can drive it directly.
import * as mediasoup from "mediasoup";
import type { types as ms } from "mediasoup";

export type MediaRole = "CALLER" | "AGENT";
export const MEDIA_ROLES: readonly MediaRole[] = ["CALLER", "AGENT"];
export type Direction = "send" | "recv";

export type SfuErrorCode = "NOT_FOUND" | "CONFLICT" | "BAD_REQUEST" | "SERVICE_UNAVAILABLE" | "INTERNAL_ERROR";

/** Failure with a status the HTTP layer can show to the backend. Messages never hold request bodies. */
export class SfuError extends Error {
  constructor(
    readonly code: SfuErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SfuError";
  }
}

export type SfuLog = {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
};

export type MediaServerOptions = {
  rtcPort: number;
  workers: number;
  announcedIp: string;
  /** Default 0.0.0.0. */
  listenIp?: string;
  log?: SfuLog;
  clock?: () => number;
  /** A room with no connected transport for this long is closed (backend crash must not leak routers). */
  roomIdleMs?: number;
  sweepIntervalMs?: number;
  /** Wait before starting a replacement for a dead worker (also between failed attempts). */
  workerRestartDelayMs?: number;
};

export type TransportParams = {
  id: string;
  iceParameters: unknown;
  iceCandidates: unknown[];
  dtlsParameters: unknown;
};
export type ConsumerParams = { id: string; producerId: string; kind: "audio"; rtpParameters: unknown };
export type PeerTransportState = {
  direction: Direction;
  iceState: string;
  dtlsState: string;
  bytesReceived: number;
  bytesSent: number;
};
export type PeerState = { connected: boolean; transports: PeerTransportState[] };

export interface MediaServer {
  /** Resolves when every worker is up. */
  start(): Promise<void>;
  /** Creates the room when missing; concurrent calls for one uuid share one router. */
  openRoom(callUuid: string): Promise<{ rtpCapabilities: unknown; created: boolean }>;
  /** Idempotent. */
  closeRoom(callUuid: string): Promise<void>;
  listRooms(): string[];
  createTransport(callUuid: string, role: MediaRole, direction: Direction): Promise<TransportParams>;
  connectTransport(callUuid: string, role: MediaRole, transportId: string, dtlsParameters: unknown): Promise<void>;
  restartIce(callUuid: string, role: MediaRole, transportId: string): Promise<{ iceParameters: unknown }>;
  produce(callUuid: string, role: MediaRole, transportId: string, rtpParameters: unknown): Promise<{ producerId: string }>;
  /** null while the other peer is not producing. The consumer starts paused. */
  consume(callUuid: string, role: MediaRole, transportId: string, rtpCapabilities: unknown): Promise<ConsumerParams | null>;
  resumeConsumer(callUuid: string, role: MediaRole, consumerId: string): Promise<void>;
  peerState(callUuid: string, role: MediaRole): Promise<PeerState>;
  /** Closes rooms that were idle too long. Runs on a timer; exposed for tests. */
  sweep(): Promise<string[]>;
  /** Health: how many workers are up. */
  workerStatus(): { alive: number; total: number };
  /** Rooms per worker slot (a dead worker has none). */
  roomCounts(): number[];
  /** Stops timers, closes every room and worker. */
  close(): Promise<void>;
  /** For tests of worker recovery: the OS pid of each live worker, by slot index. */
  workerPids(): (number | null)[];
}

/** Opus only; FEC makes short packet loss inaudible. */
const MEDIA_CODECS: ms.RouterRtpCodecCapability[] = [
  {
    kind: "audio",
    mimeType: "audio/opus",
    clockRate: 48000,
    channels: 2,
    parameters: { useinbandfec: 1 },
  },
];

const CONNECTED_ICE_STATES = new Set(["connected", "completed"]);
const DEFAULT_ROOM_IDLE_MS = 10 * 60_000;
const DEFAULT_SWEEP_INTERVAL_MS = 30_000;
const DEFAULT_RESTART_DELAY_MS = 1000;
const OPEN_ATTEMPTS = 2;

const opposite = (role: MediaRole): MediaRole => (role === "CALLER" ? "AGENT" : "CALLER");

type Slot = {
  index: number;
  port: number;
  worker: ms.Worker | null;
  webRtcServer: ms.WebRtcServer | null;
  rooms: Set<Room>;
  /** Rooms being created right now, so concurrent opens still spread across workers. */
  reserved: number;
  restartTimer: ReturnType<typeof setTimeout> | null;
  onDied: ((err: Error) => void) | null;
};

type Peer = {
  send: ms.WebRtcTransport | null;
  recv: ms.WebRtcTransport | null;
  producer: ms.Producer | null;
  consumer: ms.Consumer | null;
};

type Room = {
  callUuid: string;
  slot: Slot;
  router: ms.Router;
  peers: Record<MediaRole, Peer>;
  /** Since when no transport is connected; null while one is. */
  idleSince: number | null;
  closed: boolean;
  /** Operations of one room run one after the other, so "one producer per peer" cannot be raced. */
  tail: Promise<unknown>;
};

const newPeer = (): Peer => ({ send: null, recv: null, producer: null, consumer: null });

const isOpen = <T extends { closed: boolean }>(x: T | null): x is T => x !== null && !x.closed;

export function createMediaServer(opts: MediaServerOptions): MediaServer {
  const log: SfuLog = opts.log ?? {
    info: (m) => console.info(`[sfu] ${m}`),
    warn: (m) => console.warn(`[sfu] ${m}`),
    error: (m) => console.error(`[sfu] ${m}`),
  };
  const clock = opts.clock ?? Date.now;
  const roomIdleMs = opts.roomIdleMs ?? DEFAULT_ROOM_IDLE_MS;
  const restartDelayMs = opts.workerRestartDelayMs ?? DEFAULT_RESTART_DELAY_MS;

  const slots: Slot[] = Array.from({ length: opts.workers }, (_, index) => ({
    index,
    port: opts.rtcPort + index,
    worker: null,
    webRtcServer: null,
    rooms: new Set(),
    reserved: 0,
    restartTimer: null,
    onDied: null,
  }));
  const rooms = new Map<string, Room>();
  const opening = new Map<string, Promise<Room>>();
  let closing = false;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  // --- workers -------------------------------------------------------------------------------

  async function startSlot(slot: Slot): Promise<void> {
    const worker = await mediasoup.createWorker({ logLevel: "warn" });
    let webRtcServer: ms.WebRtcServer;
    try {
      webRtcServer = await worker.createWebRtcServer({
        listenInfos: (["udp", "tcp"] as const).map((protocol) => ({
          protocol,
          ip: opts.listenIp ?? "0.0.0.0",
          announcedAddress: opts.announcedIp,
          port: slot.port,
        })),
      });
    } catch (err) {
      worker.close();
      throw err;
    }
    if (closing) {
      worker.close();
      return;
    }
    slot.worker = worker;
    slot.webRtcServer = webRtcServer;
    slot.onDied = (err) => onWorkerDied(slot, worker, err);
    worker.once("died", slot.onDied);
  }

  function onWorkerDied(slot: Slot, worker: ms.Worker, err: Error): void {
    if (slot.worker !== worker) return;
    log.error(`worker ${slot.index} died (${err.message}); dropping ${slot.rooms.size} room(s)`);
    slot.worker = null;
    slot.webRtcServer = null;
    for (const room of [...slot.rooms]) forgetRoom(room);
    scheduleRestart(slot);
  }

  function scheduleRestart(slot: Slot): void {
    if (closing || slot.restartTimer) return;
    slot.restartTimer = setTimeout(() => {
      slot.restartTimer = null;
      startSlot(slot).then(
        () => log.info(`worker ${slot.index} restarted`),
        (err) => {
          log.error(`worker ${slot.index} restart failed: ${err instanceof Error ? err.message : "error"}`);
          scheduleRestart(slot);
        },
      );
    }, restartDelayMs);
  }

  const load = (s: Slot) => s.rooms.size + s.reserved;

  function chooseSlot(): Slot {
    let best: Slot | null = null;
    for (const s of slots) {
      if (s.worker && s.webRtcServer && (best === null || load(s) < load(best))) best = s;
    }
    if (!best) throw new SfuError("SERVICE_UNAVAILABLE", "No media worker is available");
    return best;
  }

  // --- rooms ---------------------------------------------------------------------------------

  /** Removes the room from every index and closes its router (which closes all its transports). */
  function forgetRoom(room: Room): void {
    room.closed = true;
    rooms.delete(room.callUuid);
    room.slot.rooms.delete(room);
    try {
      room.router.close();
    } catch {
      // The worker is already gone: nothing left to release.
    }
  }

  async function createRoom(callUuid: string): Promise<Room> {
    const slot = chooseSlot();
    slot.reserved++;
    try {
      const router = await slot.worker!.createRouter({ mediaCodecs: MEDIA_CODECS });
      const room: Room = {
        callUuid,
        slot,
        router,
        peers: { CALLER: newPeer(), AGENT: newPeer() },
        idleSince: clock(),
        closed: false,
        tail: Promise.resolve(),
      };
      if (closing || slot.worker === null) {
        router.close();
        throw new SfuError("SERVICE_UNAVAILABLE", "No media worker is available");
      }
      rooms.set(callUuid, room);
      slot.rooms.add(room);
      return room;
    } finally {
      slot.reserved--;
    }
  }

  async function openRoom(callUuid: string) {
    if (closing) throw new SfuError("SERVICE_UNAVAILABLE", "Media server is shutting down");
    for (let attempt = 1; ; attempt++) {
      const existing = rooms.get(callUuid);
      if (existing) return { rtpCapabilities: existing.router.rtpCapabilities as unknown, created: false };

      let pending = opening.get(callUuid);
      const leader = pending === undefined;
      if (!pending) {
        pending = createRoom(callUuid);
        opening.set(callUuid, pending);
        // The map entry goes as soon as the room exists or failed, before any waiter continues.
        const clear = () => {
          if (opening.get(callUuid) === pending) opening.delete(callUuid);
        };
        pending.then(clear, clear);
      }
      try {
        const room = await pending;
        return { rtpCapabilities: room.router.rtpCapabilities as unknown, created: leader };
      } catch (err) {
        // A worker may die while its router is being created: once more on another worker.
        if (attempt < OPEN_ATTEMPTS && !closing && chooseableSlots() > 0) continue;
        if (err instanceof SfuError) throw err;
        log.error(`createRouter failed: ${err instanceof Error ? err.message : "error"}`);
        throw new SfuError("SERVICE_UNAVAILABLE", "Could not create the room", { cause: err });
      }
    }
  }

  function chooseableSlots(): number {
    return slots.filter((s) => s.worker && s.webRtcServer).length;
  }

  async function closeRoom(callUuid: string): Promise<void> {
    const pending = opening.get(callUuid);
    if (pending) await pending.catch(() => undefined);
    const room = rooms.get(callUuid);
    if (room) forgetRoom(room);
  }

  /** Looks the room up and runs `fn` after the room's earlier operations. */
  function inRoom<T>(callUuid: string, fn: (room: Room) => Promise<T>): Promise<T> {
    const room = rooms.get(callUuid);
    if (!room) return Promise.reject(new SfuError("NOT_FOUND", "Room not found"));
    const run = room.tail.then(async () => {
      if (room.closed) throw new SfuError("NOT_FOUND", "Room not found");
      try {
        return await fn(room);
      } catch (err) {
        // The room can be closed (or its worker die) while an operation waits for mediasoup.
        if (room.closed) throw new SfuError("NOT_FOUND", "Room not found");
        throw err;
      }
    });
    room.tail = run.catch(() => undefined);
    return run;
  }

  /** Turns an error from mediasoup into an SfuError. `clientInput` = the parameters came from the caller. */
  function fail(err: unknown, clientInput: boolean): never {
    if (err instanceof SfuError) throw err;
    if (err instanceof mediasoup.errors.WorkerClosedError) {
      throw new SfuError("SERVICE_UNAVAILABLE", "Media worker is not available", { cause: err });
    }
    // mediasoup's messages quote the offending values, so they stay out of responses.
    if (clientInput) throw new SfuError("BAD_REQUEST", "Invalid or unsupported media parameters", { cause: err });
    log.error(`mediasoup operation failed: ${err instanceof Error ? err.name : "error"}`);
    throw new SfuError("INTERNAL_ERROR", "Media operation failed", { cause: err });
  }

  function findTransport(peer: Peer, transportId: string): { transport: ms.WebRtcTransport; direction: Direction } {
    for (const direction of ["send", "recv"] as const) {
      const t = peer[direction];
      if (isOpen(t) && t.id === transportId) return { transport: t, direction };
    }
    throw new SfuError("NOT_FOUND", "Transport not found");
  }

  const connectedTransports = new WeakSet<ms.WebRtcTransport>();

  function roomIsConnected(room: Room): boolean {
    for (const role of MEDIA_ROLES) {
      for (const direction of ["send", "recv"] as const) {
        const t = room.peers[role][direction];
        if (isOpen(t) && CONNECTED_ICE_STATES.has(t.iceState)) return true;
      }
    }
    return false;
  }

  // --- peer operations -----------------------------------------------------------------------

  const server: MediaServer = {
    async start() {
      try {
        await Promise.all(slots.map(startSlot));
      } catch (err) {
        await server.close();
        throw err;
      }
      sweepTimer = setInterval(() => void server.sweep(), opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
      sweepTimer.unref();
    },

    openRoom,
    closeRoom,
    listRooms: () => [...rooms.keys()],

    createTransport(callUuid, role, direction) {
      return inRoom(callUuid, async (room) => {
        const webRtcServer = room.slot.webRtcServer;
        if (!webRtcServer) throw new SfuError("SERVICE_UNAVAILABLE", "No media worker is available");
        let transport: ms.WebRtcTransport;
        try {
          transport = await room.router.createWebRtcTransport({
            webRtcServer,
            enableUdp: true,
            enableTcp: true,
            preferUdp: true,
          });
        } catch (err) {
          fail(err, false);
        }
        // Replace: closing the old transport also closes its producer or consumer.
        const peer = room.peers[role];
        const old = peer[direction];
        peer[direction] = transport;
        if (direction === "send") peer.producer = null;
        else peer.consumer = null;
        if (isOpen(old)) old.close();
        return {
          id: transport.id,
          iceParameters: transport.iceParameters,
          iceCandidates: transport.iceCandidates,
          dtlsParameters: transport.dtlsParameters,
        };
      });
    },

    connectTransport(callUuid, role, transportId, dtlsParameters) {
      return inRoom(callUuid, async (room) => {
        const { transport } = findTransport(room.peers[role], transportId);
        if (connectedTransports.has(transport)) throw new SfuError("CONFLICT", "Transport is already connected");
        try {
          await transport.connect({ dtlsParameters: dtlsParameters as ms.DtlsParameters });
        } catch (err) {
          fail(err, true);
        }
        connectedTransports.add(transport);
      });
    },

    restartIce(callUuid, role, transportId) {
      return inRoom(callUuid, async (room) => {
        const { transport } = findTransport(room.peers[role], transportId);
        try {
          return { iceParameters: (await transport.restartIce()) as unknown };
        } catch (err) {
          fail(err, false);
        }
      });
    },

    produce(callUuid, role, transportId, rtpParameters) {
      return inRoom(callUuid, async (room) => {
        const peer = room.peers[role];
        const { transport, direction } = findTransport(peer, transportId);
        if (direction !== "send") throw new SfuError("CONFLICT", "A producer needs the send transport");
        if (isOpen(peer.producer)) throw new SfuError("CONFLICT", "This peer already has a producer");
        try {
          const producer = await transport.produce({ kind: "audio", rtpParameters: rtpParameters as ms.RtpParameters });
          peer.producer = producer;
          return { producerId: producer.id };
        } catch (err) {
          fail(err, true);
        }
      });
    },

    consume(callUuid, role, transportId, rtpCapabilities) {
      return inRoom(callUuid, async (room) => {
        const peer = room.peers[role];
        const { transport, direction } = findTransport(peer, transportId);
        if (direction !== "recv") throw new SfuError("CONFLICT", "A consumer needs the recv transport");
        const source = room.peers[opposite(role)].producer;
        if (!isOpen(source)) return null;
        const capabilities = rtpCapabilities as ms.RtpCapabilities;
        try {
          if (!room.router.canConsume({ producerId: source.id, rtpCapabilities: capabilities })) {
            throw new SfuError("CONFLICT", "These RTP capabilities cannot consume the producer");
          }
          // One consumer per peer: asking again replaces it (the producer may have been renewed).
          const previous = peer.consumer;
          peer.consumer = null;
          if (isOpen(previous)) previous.close();
          const consumer = await transport.consume({ producerId: source.id, rtpCapabilities: capabilities, paused: true });
          peer.consumer = consumer;
          return { id: consumer.id, producerId: source.id, kind: "audio" as const, rtpParameters: consumer.rtpParameters as unknown };
        } catch (err) {
          fail(err, true);
        }
      });
    },

    resumeConsumer(callUuid, role, consumerId) {
      return inRoom(callUuid, async (room) => {
        const consumer = room.peers[role].consumer;
        if (!isOpen(consumer) || consumer.id !== consumerId) throw new SfuError("NOT_FOUND", "Consumer not found");
        try {
          await consumer.resume();
        } catch (err) {
          fail(err, false);
        }
      });
    },

    async peerState(callUuid, role) {
      const room = rooms.get(callUuid);
      if (!room) throw new SfuError("NOT_FOUND", "Room not found");
      const transports: PeerTransportState[] = [];
      for (const direction of ["send", "recv"] as const) {
        const t = room.peers[role][direction];
        if (!isOpen(t)) continue;
        let bytesReceived = 0;
        let bytesSent = 0;
        try {
          const [stats] = await t.getStats();
          bytesReceived = stats?.bytesReceived ?? 0;
          bytesSent = stats?.bytesSent ?? 0;
        } catch {
          // Closed while asking: report what we know.
        }
        transports.push({ direction, iceState: t.iceState, dtlsState: t.dtlsState, bytesReceived, bytesSent });
      }
      return { connected: transports.some((t) => CONNECTED_ICE_STATES.has(t.iceState)), transports };
    },

    async sweep() {
      const now = clock();
      const expired: string[] = [];
      for (const room of [...rooms.values()]) {
        if (roomIsConnected(room)) {
          room.idleSince = null;
        } else if (room.idleSince === null) {
          room.idleSince = now;
        } else if (now - room.idleSince >= roomIdleMs) {
          expired.push(room.callUuid);
          forgetRoom(room);
        }
      }
      if (expired.length > 0) log.warn(`closed ${expired.length} idle room(s)`);
      return expired;
    },

    workerStatus: () => ({ alive: chooseableSlots(), total: slots.length }),

    roomCounts: () => slots.map((s) => s.rooms.size),

    workerPids: () => slots.map((s) => s.worker?.pid ?? null),

    async close() {
      if (closing) return;
      closing = true;
      if (sweepTimer) clearInterval(sweepTimer);
      for (const room of [...rooms.values()]) forgetRoom(room);
      for (const slot of slots) {
        if (slot.restartTimer) clearTimeout(slot.restartTimer);
        slot.restartTimer = null;
        const worker = slot.worker;
        slot.worker = null;
        slot.webRtcServer = null;
        if (worker && slot.onDied) worker.off("died", slot.onDied);
        worker?.close();
      }
    },
  };

  return server;
}
