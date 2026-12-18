// Real audio proof: two headless Chromium pages (mediasoup-client, fake microphone) talk through the real
// SFU over real ICE/DTLS/SRTP. Skipped when no Chrome for Testing is installed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRecordingOutbox, type RecordingOutbox } from "../../sfu/recording/delivery";
import { mergeRecording } from "../../sfu/recording/merge";
import { findChrome, launchChrome, type Chrome } from "./chrome";
import { API_KEY, startTestSfu, stopAllTestSfus, type TestSfu } from "./helpers";

const chromePath = findChrome();
const maybe = chromePath ? describe : describe.skip;
const ffmpegPath = Bun.which("ffmpeg") ?? Bun.which("ffmpeg", { PATH: "/opt/homebrew/bin:/usr/local/bin" });
const ffprobePath = Bun.which("ffprobe") ?? Bun.which("ffprobe", { PATH: "/opt/homebrew/bin:/usr/local/bin" });
const maybeRecording = chromePath && ffmpegPath && ffprobePath ? describe : describe.skip;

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
/** The SFU the page's /api proxy talks to (the recording test swaps in its own). */
let upstream = () => sfu.baseUrl;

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
        const response = await fetch(upstream() + url.pathname.slice(4) + url.search, {
          method: req.method,
          headers: { "X-API-Key": API_KEY, "Content-Type": "application/json" },
          body: req.method === "GET" || req.method === "DELETE" ? undefined : await req.text(),
        });
        return new Response(await response.text(), { status: response.status, headers: { "Content-Type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  chrome = await launchChrome(chromePath);
}, 45_000);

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

type Delivery = { headers: Headers; body: Uint8Array } | { failure: unknown };

async function run(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, stderr };
}

/** Peak level (dBFS) of one channel of `file`, optionally from `fromSec` on. -Infinity for digital silence. */
async function channelPeakDb(file: string, channel: 0 | 1, fromSec = 0): Promise<number> {
  const r = await run([ffmpegPath!, "-hide_banner", "-nostdin", "-ss", String(fromSec), "-i", file, "-af", `pan=mono|c0=c${channel},volumedetect`, "-f", "null", "-"]);
  expect(r.code).toBe(0);
  const m = r.stderr.match(/max_volume:\s*(-?[\d.]+|-inf) dB/);
  if (!m) return Number.NEGATIVE_INFINITY;
  return m[1] === "-inf" ? Number.NEGATIVE_INFINITY : Number.parseFloat(m[1]!);
}

maybeRecording("recording a real call through the SFU (Chromium fake mic + ffmpeg)", () => {
  test(
    "armed mid-call, caller producer renewed once, room closed → one stereo Ogg Opus file posted to the backend webhook",
    async () => {
      const WEBHOOK_KEY = "test-webhook-key-0123456789";
      const room = "AUDIO-REC-PROOF";
      const consentId = 4242;
      const root = await mkdtemp(join(tmpdir(), "sfu-rec-audio-"));
      const delivered = Promise.withResolvers<Delivery>();
      // Fake backend: the ingest webhook of R-PF3.
      const backend = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const url = new URL(req.url);
          if (req.headers.get("x-api-key") !== WEBHOOK_KEY) return new Response("unauthorized", { status: 401 });
          if (req.method === "POST" && url.pathname === `/internal/sfu/recordings/${room}`) {
            delivered.resolve({ headers: req.headers, body: new Uint8Array(await req.arrayBuffer()) });
            return Response.json({ ok: true }, { status: 201 });
          }
          if (req.method === "POST" && url.pathname === `/internal/sfu/recordings/${room}/failed`) {
            delivered.resolve({ failure: await req.json() });
            return new Response(null, { status: 204 });
          }
          return new Response("not found", { status: 404 });
        },
      });
      const quiet = { info: () => {}, warn: () => {}, error: (m: string) => console.error(m) };
      let outbox: RecordingOutbox | null = null;
      const recSfu = await startTestSfu({ recording: { root, maxDurationMs: 60_000, onStopped: (uuid) => outbox?.submit(uuid) } });
      outbox = createRecordingOutbox({
        root,
        backendUrl: `http://127.0.0.1:${backend.port}`,
        webhookKey: WEBHOOK_KEY,
        orphanMs: 120_000,
        roomStatus: (uuid) => recSfu.media.recordingRoomStatus(uuid),
        merge: (m) => mergeRecording(m, { root, ffmpegPath: ffmpegPath!, ffprobePath: ffprobePath!, maxDurationMs: 60_000, log: quiet }),
        log: quiet,
      });
      upstream = () => recSfu.baseUrl;
      const sfuApi = (method: string, path: string, body?: unknown) =>
        fetch(recSfu.baseUrl + path, {
          method,
          headers: { "X-API-Key": API_KEY, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });

      try {
        const origin = `http://127.0.0.1:${web.port}/`;
        const a = await chrome.newPage(origin);
        const b = await chrome.newPage(origin);
        for (const page of [a, b]) {
          expect(await until(() => page.evaluate<string>("typeof renewSend"), (t) => t === "function", 5000)).toBe("function");
        }
        const started = await Promise.all([
          a.evaluate<{ ok: boolean; recv: string }>(`startPeer({room:"${room}",role:"CALLER"})`),
          b.evaluate<{ ok: boolean; recv: string }>(`startPeer({room:"${room}",role:"AGENT"})`),
        ]);
        expect(started.every((s) => s.ok)).toBe(true);
        await Promise.all([
          a.evaluate(`consumeFromOther({room:"${room}",role:"CALLER",transportId:"${started[0].recv}",timeoutMs:5000})`),
          b.evaluate(`consumeFromOther({room:"${room}",role:"AGENT",transportId:"${started[1].recv}",timeoutMs:5000})`),
        ]);
        const flowing = (s: Stats) => s.inboundBytes > 2000 && s.outboundBytes > 2000;
        await Promise.all([until(() => a.evaluate<Stats>("mediaStats()"), flowing, 6000), until(() => b.evaluate<Stats>("mediaStats()"), flowing, 6000)]);

        // Mid-call: the backend arms the room (consent GIVEN). Both producers already exist.
        const armedAt = Date.now();
        const arm = await sfuApi("PUT", `/rooms/${room}/recording`, { consentId });
        expect(arm.status).toBe(201);
        await Bun.sleep(2000);

        // Reconnect: the caller's producer is replaced; its old leg closes and a new leg (segment) starts.
        type RecState = { active: boolean; legs: { role: string; segments: number; packets: number }[] };
        const recState = async () => (await (await sfuApi("GET", `/rooms/${room}/recording`)).json()) as RecState;
        const renewed = await a.evaluate<{ ok: boolean; producerId: string }>(`renewSend({room:"${room}",role:"CALLER"})`);
        expect(renewed.ok).toBe(true);
        // A segment is added on a leg's first packet: two caller segments = the renewed producer's audio arrives.
        const newLegFlowing = (s: RecState) => (s.legs.find((l) => l.role === "CALLER")?.segments ?? 0) >= 2;
        const afterRenew = await until(recState, newLegFlowing, 10_000);
        expect(newLegFlowing(afterRenew)).toBe(true);
        // From here on, the caller's channel can only come from the renewed producer.
        const renewedAtSec = (Date.now() - armedAt) / 1000;
        await Bun.sleep(3000);
        const state = await recState();
        expect(state.active).toBe(true);
        expect(state.legs.find((l) => l.role === "CALLER")?.segments).toBe(2);
        expect(state.legs.filter((l) => l.role === "AGENT").every((l) => l.packets > 0)).toBe(true);

        // Hang up: the room closes, the recording stops, merge + delivery run in the background.
        const closeRes = await sfuApi("DELETE", `/rooms/${room}`);
        expect(closeRes.status).toBe(204);
        const talkSec = (Date.now() - armedAt) / 1000;
        await a.close();
        await b.close();

        const delivery = await Promise.race([delivered.promise, Bun.sleep(30_000).then(() => null)]);
        if (!delivery) throw new Error("the SFU never called the backend webhook");
        if ("failure" in delivery) throw new Error(`the SFU reported a failure: ${JSON.stringify(delivery.failure)}`);
        const { headers, body } = delivery;
        expect(headers.get("content-type")).toBe("audio/ogg;codecs=opus");
        expect(headers.get("x-recording-consent-id")).toBe(String(consentId));
        expect(headers.get("x-recording-sha256")).toBe(new Bun.CryptoHasher("sha256").update(body).digest("hex"));
        const startedAt = Date.parse(headers.get("x-recording-started-at")!);
        const stoppedAt = Date.parse(headers.get("x-recording-stopped-at")!);
        const windowSec = (stoppedAt - startedAt) / 1000;
        expect(Math.abs(windowSec - talkSec)).toBeLessThan(0.5);
        expect(Number(headers.get("x-recording-duration-sec"))).toBe(Math.max(1, Math.round(windowSec)));
        expect(headers.get("x-recording-truncated")).toBeNull();

        const file = join(root, "delivered.ogg");
        await Bun.write(file, body);
        const probe = await run([ffprobePath!, "-v", "error", "-show_entries", "format=format_name,duration:stream=codec_name,channels", "-of", "json", file]);
        expect(probe.code).toBe(0);
        const info = JSON.parse(probe.stdout) as { format: { format_name: string; duration: string }; streams: { codec_name: string; channels: number }[] };
        console.log("recording", JSON.stringify({ talkSec, windowSec, renewedAtSec, ...info }));
        expect(info.format.format_name).toBe("ogg");
        expect(info.streams).toHaveLength(1);
        expect(info.streams[0]!.codec_name).toBe("opus");
        expect(info.streams[0]!.channels).toBe(2);
        expect(Math.abs(Number.parseFloat(info.format.duration) - windowSec)).toBeLessThan(0.5);

        // Both channels carry the fake microphone's beep (left = caller, right = agent), not silence;
        // the caller's channel still does after its producer was renewed.
        const peaks = {
          caller: await channelPeakDb(file, 0),
          agent: await channelPeakDb(file, 1),
          callerAfterRenew: await channelPeakDb(file, 0, renewedAtSec),
        };
        console.log("channel peaks dBFS", JSON.stringify(peaks));
        expect(peaks.caller).toBeGreaterThan(-40);
        expect(peaks.agent).toBeGreaterThan(-40);
        expect(peaks.callerAfterRenew).toBeGreaterThan(-40);

        // Delivered → the SFU removes its plaintext copy.
        await outbox.idle();
        expect(await Bun.file(join(root, room, "manifest.json")).exists()).toBe(false);
      } finally {
        upstream = () => sfu.baseUrl;
        outbox.close();
        await backend.stop(true);
        await rm(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

  test(
    "hold silences both peers' received audio while recording keeps both legs, and resume restores both",
    async () => {
      const WEBHOOK_KEY = "test-webhook-key-0123456789";
      const room = "AUDIO-HOLD-PROOF";
      const consentId = 5151;
      const root = await mkdtemp(join(tmpdir(), "sfu-hold-audio-"));
      const delivered = Promise.withResolvers<Delivery>();
      const backend = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const url = new URL(req.url);
          if (req.headers.get("x-api-key") !== WEBHOOK_KEY) return new Response("unauthorized", { status: 401 });
          if (req.method === "POST" && url.pathname === `/internal/sfu/recordings/${room}`) {
            delivered.resolve({ headers: req.headers, body: new Uint8Array(await req.arrayBuffer()) });
            return Response.json({ ok: true }, { status: 201 });
          }
          if (req.method === "POST" && url.pathname === `/internal/sfu/recordings/${room}/failed`) {
            delivered.resolve({ failure: await req.json() });
            return new Response(null, { status: 204 });
          }
          return new Response("not found", { status: 404 });
        },
      });
      const quiet = { info: () => {}, warn: () => {}, error: (m: string) => console.error(m) };
      let outbox: RecordingOutbox | null = null;
      const holdSfu = await startTestSfu({ recording: { root, maxDurationMs: 60_000, onStopped: (uuid) => outbox?.submit(uuid) } });
      outbox = createRecordingOutbox({
        root,
        backendUrl: `http://127.0.0.1:${backend.port}`,
        webhookKey: WEBHOOK_KEY,
        orphanMs: 120_000,
        roomStatus: (uuid) => holdSfu.media.recordingRoomStatus(uuid),
        merge: (m) => mergeRecording(m, { root, ffmpegPath: ffmpegPath!, ffprobePath: ffprobePath!, maxDurationMs: 60_000, log: quiet }),
        log: quiet,
      });
      upstream = () => holdSfu.baseUrl;
      const sfuApi = (method: string, path: string, body?: unknown) =>
        fetch(holdSfu.baseUrl + path, {
          method,
          headers: { "X-API-Key": API_KEY, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });

      try {
        const origin = `http://127.0.0.1:${web.port}/`;
        const a = await chrome.newPage(origin);
        const b = await chrome.newPage(origin);
        for (const page of [a, b]) {
          expect(await until(() => page.evaluate<string>("typeof startPeer"), (t) => t === "function", 5000)).toBe("function");
        }
        const started = await Promise.all([
          a.evaluate<{ ok: boolean; recv: string }>(`startPeer({room:"${room}",role:"CALLER"})`),
          b.evaluate<{ ok: boolean; recv: string }>(`startPeer({room:"${room}",role:"AGENT"})`),
        ]);
        await Promise.all([
          a.evaluate(`consumeFromOther({room:"${room}",role:"CALLER",transportId:"${started[0].recv}",timeoutMs:5000})`),
          b.evaluate(`consumeFromOther({room:"${room}",role:"AGENT",transportId:"${started[1].recv}",timeoutMs:5000})`),
        ]);
        const flowing = (s: Stats) => s.inboundBytes > 2000 && s.inboundEnergy > 0;
        await Promise.all([until(() => a.evaluate<Stats>("mediaStats()"), flowing, 6000), until(() => b.evaluate<Stats>("mediaStats()"), flowing, 6000)]);

        // Arm recording, then put the room on hold.
        expect((await sfuApi("PUT", `/rooms/${room}/recording`, { consentId })).status).toBe(201);
        expect((await sfuApi("POST", `/rooms/${room}/hold`)).status).toBe(204);

        // Wait for in-flight RTP + Chromium NetEQ PLC fade-out (~500 ms) to drain, then verify zero inbound RTP and silence during hold.
        await Bun.sleep(700);
        const [aHoldStart, bHoldStart] = await Promise.all([a.evaluate<Stats>("mediaStats()"), b.evaluate<Stats>("mediaStats()")]);
        await Bun.sleep(1500);
        const [aHoldEnd, bHoldEnd] = await Promise.all([a.evaluate<Stats>("mediaStats()"), b.evaluate<Stats>("mediaStats()")]);
        expect(aHoldEnd.inboundPackets - aHoldStart.inboundPackets).toBe(0);
        expect(bHoldEnd.inboundPackets - bHoldStart.inboundPackets).toBe(0);
        expect(aHoldEnd.inboundEnergy - aHoldStart.inboundEnergy).toBeLessThan(1e-4);
        expect(bHoldEnd.inboundEnergy - bHoldStart.inboundEnergy).toBeLessThan(1e-4);

        // Recording still received audio on both legs during hold.
        type RecState = { active: boolean; legs: { role: string; packets: number }[] };
        const recDuringHold = (await (await sfuApi("GET", `/rooms/${room}/recording`)).json()) as RecState;
        expect(recDuringHold.active).toBe(true);
        expect(recDuringHold.legs.find((l) => l.role === "CALLER")?.packets).toBeGreaterThan(20);
        expect(recDuringHold.legs.find((l) => l.role === "AGENT")?.packets).toBeGreaterThan(20);

        // Resume room -> both sides hear audio again.
        expect((await sfuApi("DELETE", `/rooms/${room}/hold`)).status).toBe(204);
        const resumedA = await until(() => a.evaluate<Stats>("mediaStats()"), (s) => s.inboundPackets > aHoldEnd.inboundPackets + 15 && s.inboundEnergy > aHoldEnd.inboundEnergy, 6000);
        const resumedB = await until(() => b.evaluate<Stats>("mediaStats()"), (s) => s.inboundPackets > bHoldEnd.inboundPackets + 15 && s.inboundEnergy > bHoldEnd.inboundEnergy, 6000);
        expect(resumedA.inboundPackets).toBeGreaterThan(aHoldEnd.inboundPackets + 15);
        expect(resumedB.inboundPackets).toBeGreaterThan(bHoldEnd.inboundPackets + 15);

        expect((await sfuApi("DELETE", `/rooms/${room}`)).status).toBe(204);
        await a.close();
        await b.close();

        const delivery = await Promise.race([delivered.promise, Bun.sleep(30_000).then(() => null)]);
        if (!delivery || "failure" in delivery) throw new Error(`recording delivery failed: ${JSON.stringify(delivery)}`);
        const file = join(root, "hold-delivered.ogg");
        await Bun.write(file, delivery.body);
        expect(await channelPeakDb(file, 0)).toBeGreaterThan(-40);
        expect(await channelPeakDb(file, 1)).toBeGreaterThan(-40);
      } finally {
        upstream = () => sfu.baseUrl;
        outbox.close();
        await backend.stop(true);
        await rm(root, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

