import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

// The microphone prompt answered late, dismissed or refused must not cost the call its audio: the engine listens to the
// other side first, and enabling the mic later (button or permission change) only produces; it never rebuilds the
// transports, which on the SFU would close our consumer and leave this side silent.

type Listener = (...args: any[]) => void;

class FakeTransport {
  static seq = 0;
  readonly id: string;
  closed = false;
  connectionState = "new";
  private listeners = new Map<string, Listener>();
  constructor(readonly direction: "send" | "recv") {
    FakeTransport.seq += 1;
    this.id = `${direction}-${FakeTransport.seq}`;
  }
  on(event: string, fn: Listener) {
    this.listeners.set(event, fn);
  }
  async produce({ track }: { track: unknown }) {
    const fn = this.listeners.get("produce")!;
    const { id } = await new Promise<{ id: string }>((resolve, reject) => fn({ rtpParameters: {} }, resolve, reject));
    return { id, track, closed: false, close() {}, pause() {}, resume() {} };
  }
  async consume(params: { id: string; producerId: string }) {
    const c = { id: params.id, producerId: params.producerId, track: { kind: "audio" }, closed: false, close() { c.closed = true; } };
    return c;
  }
  close() {
    this.closed = true;
  }
  async getStats() {
    return new Map();
  }
}

class FakeDevice {
  rtpCapabilities = {};
  async load() {}
  createSendTransport() {
    return new FakeTransport("send");
  }
  createRecvTransport() {
    return new FakeTransport("recv");
  }
}

mock.module("mediasoup-client", () => ({ Device: FakeDevice }));

let VoiceEngine: typeof import("../../mock/shared/api").VoiceEngine;
let MicrophoneError: typeof import("../../mock/shared/api").MicrophoneError;
beforeAll(async () => {
  ({ VoiceEngine, MicrophoneError } = await import("../../mock/shared/api"));
});

function makeSocket(opts: { peerProducing: boolean }) {
  const emitted: string[] = [];
  let consumerSeq = 0;
  const socket = {
    disconnect() {},
    emit(event: string, payload: any, cb: (res: unknown) => void) {
      emitted.push(event);
      const ok = (data: unknown) => cb({ ok: true, data });
      switch (event) {
        case "get_rtp_capabilities":
          return ok({ rtpCapabilities: {} });
        case "create_transport":
          return ok({ id: `srv-${payload.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} });
        case "produce":
          return ok({ producerId: "my-producer" });
        case "consume":
          if (!opts.peerProducing) return ok({ consumer: null });
          consumerSeq += 1;
          return ok({ consumer: { id: `consumer-${consumerSeq}`, producerId: "peer-producer", kind: "audio", rtpParameters: {} } });
        default:
          return ok({});
      }
    },
  };
  return { socket, emitted, count: (e: string) => emitted.filter((x) => x === e).length };
}

const session = { callToken: "t", iceServers: [], signalingPath: "/ws/signaling" } as any;
const micStream = () => ({ getAudioTracks: () => [{ label: "Fake Mic", stop() {} }], getTracks: () => [{ stop() {} }] });
let gum: () => Promise<unknown>;
let permission: { state: string; onchange: (() => void) | null } | null;
const saved: Record<string, unknown> = {};
let engine: InstanceType<typeof VoiceEngine> | null = null;
const audioEls: { paused: boolean; plays: number }[] = [];

beforeEach(() => {
  FakeTransport.seq = 0;
  audioEls.length = 0;
  permission = null;
  for (const k of ["document", "MediaStream", "AudioContext", "navigator"]) saved[k] = (globalThis as any)[k];
  (globalThis as any).document = {
    createElement: () => {
      const el = {
        paused: true,
        plays: 0,
        autoplay: false,
        srcObject: null as unknown,
        remove() {},
        play() {
          el.plays += 1;
          el.paused = false;
          return Promise.resolve();
        },
      };
      audioEls.push(el);
      return el;
    },
    body: { appendChild() {} },
    addEventListener() {},
  };
  (globalThis as any).MediaStream = class {
    constructor(readonly tracks: unknown[]) {}
  };
  (globalThis as any).AudioContext = class {
    createMediaStreamSource() {
      return { connect() {} };
    }
    createAnalyser() {
      return { fftSize: 0, frequencyBinCount: 8, getByteTimeDomainData() {} };
    }
    close() {
      return Promise.resolve();
    }
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: {
      mediaDevices: { getUserMedia: () => gum() },
      permissions: {
        query: async () => {
          permission = { state: "prompt", onchange: null };
          return permission;
        },
      },
    },
  });
});

afterEach(() => {
  engine?.stopAll();
  engine = null;
  for (const k of ["document", "MediaStream", "AudioContext"]) (globalThis as any)[k] = saved[k];
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: saved.navigator });
});

async function connected(peerProducing = true) {
  const fake = makeSocket({ peerProducing });
  const micStates: string[] = [];
  engine = new VoiceEngine({ onLog: () => undefined, onMicState: (s) => micStates.push(s) });
  (engine as any).socket = fake.socket;
  return { engine, fake, micStates };
}

const notAllowed = () => Promise.reject(Object.assign(new Error("Permission dismissed"), { name: "NotAllowedError" }));
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("VoiceEngine microphone permission", () => {
  test("refused mic: still hears the other side, throws MicrophoneError, keeps media up", async () => {
    gum = notAllowed;
    const { engine, fake, micStates } = await connected();

    const err = await engine.startMedia(session, "all").catch((e) => e);

    expect(err).toBeInstanceOf(MicrophoneError);
    expect(fake.count("consume")).toBe(1);
    expect(fake.count("resume_consumer")).toBe(1);
    expect(engine.microphoneActive).toBe(false);
    expect(micStates.at(-1)).toBe("BLOCKED");
  });

  test("enabling the mic later produces on the same transports and keeps the consumer", async () => {
    gum = notAllowed;
    const { engine, fake, micStates } = await connected();
    await engine.startMedia(session, "all").catch(() => undefined);

    gum = async () => micStream();
    await engine.enableMicrophone();

    expect(engine.microphoneActive).toBe(true);
    expect(fake.count("create_transport")).toBe(2);
    expect(fake.count("consume")).toBe(1);
    expect(fake.count("produce")).toBe(1);
    expect(micStates.at(-1)).toBe("ACTIVE");
  });

  test("granting the permission later (site settings) enables the mic by itself", async () => {
    gum = notAllowed;
    const { engine, fake } = await connected();
    await engine.startMedia(session, "all").catch(() => undefined);
    await flush();
    expect(permission?.onchange).toBeFunction();

    gum = async () => micStream();
    permission!.state = "granted";
    permission!.onchange!();
    for (let i = 0; i < 5 && !engine.microphoneActive; i++) await flush();

    expect(engine.microphoneActive).toBe(true);
    expect(fake.count("produce")).toBe(1);
  });

  test("a slow mic prompt does not delay hearing the other side", async () => {
    let allow!: () => void;
    gum = () => new Promise((r) => (allow = () => r(micStream())));
    const { engine, fake } = await connected();

    const started = engine.startMedia(session, "all");
    for (let i = 0; i < 5 && fake.count("resume_consumer") === 0; i++) await flush();
    expect(fake.count("resume_consumer")).toBe(1);
    expect(fake.count("produce")).toBe(0);

    allow();
    await started;
    expect(engine.microphoneActive).toBe(true);
    expect(fake.count("consume")).toBe(1);
  });

  test("starting media again after a failed start consumes again (old consumer died with its transport)", async () => {
    const { engine, fake } = await connected();
    gum = async () => micStream();
    (engine as any).socket = {
      disconnect() {},
      emit(event: string, payload: any, cb: (res: unknown) => void) {
        if (event === "produce") return cb({ ok: false, error: { code: "SFU_ERROR", message: "boom" } });
        return fake.socket.emit(event, payload, cb);
      },
    };
    await expect(engine.startMedia(session, "all")).rejects.toThrow();
    expect(fake.count("consume")).toBe(1);

    (engine as any).socket = fake.socket;
    await engine.startMedia(session, "all");

    expect(fake.count("create_transport")).toBe(4);
    expect(fake.count("consume")).toBe(2);
    expect(engine.microphoneActive).toBe(true);
  });
});
