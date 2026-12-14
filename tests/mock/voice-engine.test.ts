import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { VoiceEngine } from "../../mock/shared/api";

// The other side refreshing its page renews its producer: the SFU closes our consumer of the old one and sends
// `producer_ready`. The engine must drop its stale consumer and consume the new producer, or this side stays silent.

type FakeConsumer = { id: string; producerId: string; track: object; closed: boolean; close(): void };

function makeFakes() {
  const emitted: { event: string; payload: unknown }[] = [];
  let producerSeq = 0;
  let consumerSeq = 0;
  /** Resolves pending `consume` acks; when holding, acks wait until release() is called. */
  const held: (() => void)[] = [];
  let holdConsume = false;

  const socket = {
    emit(event: string, payload: unknown, cb: (res: unknown) => void) {
      emitted.push({ event, payload });
      if (event === "consume") {
        const reply = () => {
          producerSeq += 1;
          cb({ ok: true, data: { consumer: { id: `srv-consumer-${producerSeq}`, producerId: `prod-${producerSeq}`, kind: "audio", rtpParameters: {} } } });
        };
        if (holdConsume) held.push(reply);
        else reply();
        return;
      }
      cb({ ok: true, data: {} });
    },
  };

  const consumers: FakeConsumer[] = [];
  const recvTransport = {
    id: "recv-1",
    async consume(params: { id: string; producerId: string }) {
      consumerSeq += 1;
      const c: FakeConsumer = {
        id: params.id,
        producerId: params.producerId,
        track: { n: consumerSeq },
        closed: false,
        close() {
          this.closed = true;
        },
      };
      consumers.push(c);
      return c;
    },
  };

  const audioEls: { removed: boolean; remove(): void; play(): Promise<void>; srcObject: unknown; autoplay: boolean }[] = [];

  return {
    emitted,
    consumers,
    audioEls,
    socket,
    recvTransport,
    device: { rtpCapabilities: {} },
    hold() {
      holdConsume = true;
    },
    release() {
      holdConsume = false;
      for (const r of held.splice(0)) r();
    },
  };
}

let fakes: ReturnType<typeof makeFakes>;
const savedDocument = (globalThis as any).document;
const savedMediaStream = (globalThis as any).MediaStream;

beforeEach(() => {
  fakes = makeFakes();
  (globalThis as any).document = {
    createElement: () => {
      const el = {
        removed: false,
        autoplay: false,
        srcObject: null as unknown,
        remove() {
          this.removed = true;
        },
        play: () => Promise.resolve(),
      };
      fakes.audioEls.push(el);
      return el;
    },
    body: { appendChild() {} },
  };
  (globalThis as any).MediaStream = class {
    constructor(readonly tracks: unknown[]) {}
  };
});

afterEach(() => {
  (globalThis as any).document = savedDocument;
  (globalThis as any).MediaStream = savedMediaStream;
});

function makeEngine(): VoiceEngine {
  const engine = new VoiceEngine({ onLog: () => undefined });
  Object.assign(engine as any, { socket: fakes.socket, recvTransport: fakes.recvTransport, device: fakes.device });
  return engine;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const consumeCount = () => fakes.emitted.filter((e) => e.event === "consume").length;

describe("VoiceEngine peer re-produce (other side reconnected)", () => {
  test("producer_ready with a live consumer replaces it with one for the new producer", async () => {
    const engine = makeEngine();
    await engine.tryConsume();
    expect(fakes.consumers).toHaveLength(1);
    const [old] = fakes.consumers;

    await engine.onPeerProduced();

    expect(consumeCount()).toBe(2);
    expect(old!.closed).toBe(true);
    expect(fakes.audioEls[0]!.removed).toBe(true);
    expect(fakes.consumers).toHaveLength(2);
    expect(fakes.consumers[1]!.closed).toBe(false);
    const resumes = fakes.emitted.filter((e) => e.event === "resume_consumer").map((e) => e.payload);
    expect(resumes.at(-1)).toEqual({ consumerId: "srv-consumer-2" });
  });

  test("producer_ready arriving while a consume is in flight consumes again afterwards", async () => {
    const engine = makeEngine();
    fakes.hold();
    const first = engine.tryConsume();
    await flush();
    expect(consumeCount()).toBe(1);

    const second = engine.onPeerProduced();
    fakes.release();
    await Promise.all([first, second]);
    for (let i = 0; i < 5 && consumeCount() < 2; i++) await flush();
    await flush();

    expect(consumeCount()).toBe(2);
    expect(fakes.consumers).toHaveLength(2);
    expect(fakes.consumers[0]!.closed).toBe(true);
    expect(fakes.consumers[1]!.closed).toBe(false);
  });

  test("without producer_ready an existing consumer is kept (no needless re-consume)", async () => {
    const engine = makeEngine();
    await engine.tryConsume();
    await engine.tryConsume();
    expect(consumeCount()).toBe(1);
    expect(fakes.consumers[0]!.closed).toBe(false);
  });
});
