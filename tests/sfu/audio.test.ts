// Real audio proof: two headless Chromium pages (mediasoup-client, fake microphone) talk through the real
// SFU over real ICE/DTLS/SRTP. Skipped when no Chrome for Testing is installed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { findChrome, launchChrome, type Chrome } from "./chrome";
import { API_KEY, startTestSfu, stopAllTestSfus, type TestSfu } from "./helpers";

const chromePath = findChrome();
const maybe = chromePath ? describe : describe.skip;

type Stats = {
  inboundBytes: number;
  inboundPackets: number;
  inboundEnergy: number;
  outboundBytes: number;
  outboundPackets: number;
  track: string | null;
  send: string | undefined;
  recv: string | undefined;
};

let sfu: TestSfu;
let chrome: Chrome;
let web: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  if (!chromePath) return;
  sfu = await startTestSfu();
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "browser", "peer.ts")], target: "browser" });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const script = await built.outputs[0]!.text();
  // Same-origin page + a proxy that adds the API key, like the backend will.
  web = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/") {
        return new Response(`<!doctype html><meta charset="utf-8"><script type="module" src="/peer.js"></script>`, {
          headers: { "Content-Type": "text/html" },
        });
      }
      if (url.pathname === "/peer.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
      if (url.pathname.startsWith("/api/")) {
        const upstream = await fetch(sfu.baseUrl + url.pathname.slice(4) + url.search, {
          method: req.method,
          headers: { "X-API-Key": API_KEY, "Content-Type": "application/json" },
          body: req.method === "GET" || req.method === "DELETE" ? undefined : await req.text(),
        });
        return new Response(await upstream.text(), { status: upstream.status, headers: { "Content-Type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  chrome = await launchChrome(chromePath);
}, 30_000);

afterAll(async () => {
  await chrome?.close();
  await web?.stop(true);
  await stopAllTestSfus();
});

async function until<T>(fn: () => Promise<T>, done: (v: T) => boolean, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (done(v) || Date.now() > deadline) return v;
    await Bun.sleep(100);
  }
}

maybe("two browsers through the SFU (real audio)", () => {
  test(
    "RTP bytes of A arrive at B and back; the SFU sees the same traffic; closing the room frees it",
    async () => {
      const origin = `http://127.0.0.1:${web.port}/`;
      const room = "AUDIO-PROOF";
      const a = await chrome.newPage(origin);
      const b = await chrome.newPage(origin);
      for (const page of [a, b]) {
        const ready = await until(() => page.evaluate<string>("typeof startPeer"), (t) => t === "function", 5000);
        expect(ready).toBe("function");
      }

      const started = await Promise.all([
        a.evaluate<{ ok: boolean; send: string; recv: string }>(`startPeer({room:"${room}",role:"CALLER"})`),
        b.evaluate<{ ok: boolean; send: string; recv: string }>(`startPeer({room:"${room}",role:"AGENT"})`),
      ]);
      expect(started.every((s) => s.ok)).toBe(true);

      await Promise.all([
        a.evaluate(`consumeFromOther({room:"${room}",role:"CALLER",transportId:"${started[0].recv}",timeoutMs:5000})`),
        b.evaluate(`consumeFromOther({room:"${room}",role:"AGENT",transportId:"${started[1].recv}",timeoutMs:5000})`),
      ]);

      const hasAudio = (s: Stats) => s.inboundBytes > 2000 && s.inboundEnergy > 0 && s.outboundBytes > 2000;
      const [sa, sb] = await Promise.all([
        until(() => a.evaluate<Stats>("mediaStats()"), hasAudio, 6000),
        until(() => b.evaluate<Stats>("mediaStats()"), hasAudio, 6000),
      ]);
      console.log("browser A stats", JSON.stringify(sa));
      console.log("browser B stats", JSON.stringify(sb));
      for (const s of [sa, sb]) {
        expect(s.send).toBe("connected");
        expect(s.recv).toBe("connected");
        expect(s.outboundPackets).toBeGreaterThan(20);
        expect(s.inboundPackets).toBeGreaterThan(20);
        expect(s.inboundBytes).toBeGreaterThan(2000);
        expect(s.inboundEnergy).toBeGreaterThan(0); // the beep of the fake microphone is audible, not silence
        expect(s.track).toBe("live");
      }

      // The SFU's own counters agree: what A sent in is what B got out.
      const call = async (path: string) => (await fetch(sfu.baseUrl + path, { headers: { "X-API-Key": API_KEY } })).json() as Promise<any>;
      const caller = await call(`/rooms/${room}/peers/CALLER`);
      const agent = await call(`/rooms/${room}/peers/AGENT`);
      console.log("SFU CALLER", JSON.stringify(caller));
      console.log("SFU AGENT", JSON.stringify(agent));
      expect(caller.connected).toBe(true);
      expect(agent.connected).toBe(true);
      const sent = (peer: any, dir: string) => peer.transports.find((t: any) => t.direction === dir);
      expect(sent(caller, "send").bytesReceived).toBeGreaterThan(2000); // A -> SFU
      expect(sent(agent, "recv").bytesSent).toBeGreaterThan(2000); // SFU -> B
      expect(sent(agent, "send").bytesReceived).toBeGreaterThan(2000); // B -> SFU
      expect(sent(caller, "recv").bytesSent).toBeGreaterThan(2000); // SFU -> A
      expect(sent(caller, "send").iceState).toMatch(/connected|completed/);
      expect(sent(caller, "send").dtlsState).toBe("connected");

      // The idle sweep does not touch a connected room.
      expect(await sfu.media.sweep()).toEqual([]);

      await fetch(`${sfu.baseUrl}/rooms/${room}`, { method: "DELETE", headers: { "X-API-Key": API_KEY } });
      expect((await call("/rooms")).count).toBe(0);
      expect((await fetch(`${sfu.baseUrl}/rooms/${room}/peers/CALLER`, { headers: { "X-API-Key": API_KEY } })).status).toBe(404);
      await a.close();
      await b.close();
    },
    30_000,
  );
});
