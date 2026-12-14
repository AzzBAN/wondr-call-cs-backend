// Real pipeline proof: real mediasoup worker, PlainTransport producers fed by ffmpeg sine waves
// (caller 440 Hz, agent 880 Hz) → DirectTransport legs → Ogg Opus segments → ffmpeg stereo merge.
// Skipped when ffmpeg/ffprobe are missing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as mediasoup from "mediasoup";
import type { types as ms } from "mediasoup";
import { MANIFEST_FILE, readManifest } from "../../../sfu/recording/manifest";
import { mergeRecording } from "../../../sfu/recording/merge";
import { openRoomRecording, type RoomRecording } from "../../../sfu/recording/room-recording";

const ffmpeg = Bun.which("ffmpeg");
const ffprobe = Bun.which("ffprobe");
const maybe = ffmpeg && ffprobe ? describe : describe.skip;

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const PT = 101;

let worker: ms.Worker;
let router: ms.Router;
let root = "";

beforeAll(async () => {
  if (!ffmpeg || !ffprobe) return;
  worker = await mediasoup.createWorker({ logLevel: "error" });
  router = await worker.createRouter({
    mediaCodecs: [{ kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2, parameters: { useinbandfec: 1 } }],
  });
  root = await mkdtemp(join(tmpdir(), "room-recording-"));
});

afterAll(async () => {
  worker?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

/** A producer on a comedia PlainTransport, fed by `ffmpeg sine=f=<hz>` for `seconds`. */
async function sineProducer(hz: number, seconds: number, ssrc: number) {
  const transport = await router.createPlainTransport({ listenInfo: { protocol: "udp", ip: "127.0.0.1" }, rtcpMux: false, comedia: true });
  const producer = await transport.produce({
    kind: "audio",
    rtpParameters: {
      codecs: [{ mimeType: "audio/opus", payloadType: PT, clockRate: 48000, channels: 2, parameters: {}, rtcpFeedback: [] }],
      encodings: [{ ssrc }],
    },
  });
  const proc = Bun.spawn(
    [
      ffmpeg!,
      ...["-v", "error", "-re", "-f", "lavfi", "-i", `sine=f=${hz}:sample_rate=48000`, "-t", String(seconds)],
      ...["-c:a", "libopus", "-b:a", "64k", "-frame_duration", "20", "-payload_type", String(PT), "-ssrc", String(ssrc)],
      ...["-f", "rtp", `rtp://127.0.0.1:${transport.tuple.localPort}?rtcpport=${transport.rtcpTuple!.localPort}`],
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "pipe" },
  );
  return {
    transport,
    producer,
    async done() {
      expect(await proc.exited).toBe(0);
    },
  };
}

/** RMS level (dB) of one channel of `file` after a narrow band-pass around `hz`. "c0" = the only channel of a mono file. */
function bandLevel(file: string, channel: "FL" | "FR" | "c0", hz: number): number {
  const r = Bun.spawnSync([
    ffmpeg!,
    ...["-hide_banner", "-nostats", "-i", file],
    ...["-af", `pan=mono|c0=${channel},bandpass=f=${hz}:width_type=q:w=8,astats=measure_perchannel=none:measure_overall=RMS_level`],
    ...["-f", "null", "-"],
  ]);
  const m = /RMS level dB: (-?[\d.]+|-inf)/.exec(r.stderr.toString());
  if (!m) throw new Error("no astats output");
  return m[1] === "-inf" ? -Infinity : Number(m[1]);
}

/** ffprobe: first stream's codec and channel count, plus the container duration. */
function probe(file: string): { streams: { codec_name: string; channels: number }[]; format: { duration: string } } {
  return JSON.parse(
    Bun.spawnSync([ffprobe!, "-v", "error", "-show_entries", "stream=codec_name,channels:format=duration", "-of", "json", file]).stdout.toString(),
  );
}

maybe("room recording with a real mediasoup worker", () => {
  test(
    "caller (440 Hz) and agent (880 Hz) legs, a renewed caller producer, merged to stereo L=caller R=agent",
    async () => {
      const opened = await openRoomRecording({
        callUuid: "REC-SINE-1",
        consentId: 42,
        root,
        router,
        maxDurationMs: 7_200_000,
        clock: Date.now,
        log: quiet,
      });
      if (!opened.ok) throw new Error("not opened");
      const recording: RoomRecording = opened.recording;
      expect(opened.resumed).toBe(false);

      const agent = await sineProducer(880, 3, 2222);
      await recording.attach("AGENT", agent.producer.id);
      const caller1 = await sineProducer(440, 1.4, 1111);
      await recording.attach("CALLER", caller1.producer.id);
      await recording.attach("CALLER", caller1.producer.id); // idempotent
      await caller1.done();
      // Reconnect: the caller's transport (and producer) is replaced; a new segment starts.
      caller1.transport.close();
      const caller2 = await sineProducer(440, 1.4, 3333);
      await recording.attach("CALLER", caller2.producer.id);
      await Promise.all([caller2.done(), agent.done()]);
      await Bun.sleep(100);

      const live = recording.view();
      expect(live.active).toBe(true);
      const byRole = Object.fromEntries(live.legs.map((l) => [l.role, l]));
      expect(byRole.CALLER!.packets).toBeGreaterThan(80);
      expect(byRole.AGENT!.packets).toBeGreaterThan(100);
      expect(byRole.CALLER!.bytes).toBeGreaterThan(0);
      expect(byRole.CALLER!.segments).toBe(2);
      expect(byRole.AGENT!.segments).toBe(1);

      await recording.stop();
      await recording.stop(); // idempotent
      expect(recording.view().active).toBe(false);

      const manifest = await readManifest(root, "REC-SINE-1");
      expect(manifest).not.toBeNull();
      expect(manifest!.state).toBe("MERGING");
      expect(manifest!.consentId).toBe(42);
      expect(manifest!.segments.map((s) => s.role).sort()).toEqual(["AGENT", "CALLER", "CALLER"]);
      for (const s of manifest!.segments) expect(s.file).toBe(`${s.role}-${s.startedAtMs}.ogg`);
      expect((await stat(join(root, "REC-SINE-1"))).mode & 0o777).toBe(0o700); // plaintext audio: owner only
      const files = (await readdir(join(root, "REC-SINE-1"))).sort();
      expect(files).toContain(MANIFEST_FILE);
      expect(files.filter((f) => f.endsWith(".ogg"))).toHaveLength(3);

      const durationMs = Date.parse(manifest!.stoppedAt!) - Date.parse(manifest!.startedAt);
      const merged = await mergeRecording(manifest!, { root, ffmpegPath: ffmpeg!, ffprobePath: ffprobe!, maxDurationMs: 7_200_000 });
      if (merged.result !== "STORED") throw new Error(`merge: ${JSON.stringify(merged)}`);
      expect(merged.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(merged.sizeBytes).toBeGreaterThan(1000);
      expect(Math.abs(merged.durationSec - durationMs / 1000)).toBeLessThanOrEqual(1);

      const out = join(root, "REC-SINE-1", "merged.ogg");
      const stereo = probe(out);
      expect(stereo.streams[0]).toMatchObject({ codec_name: "opus", channels: 2 });
      expect(Math.abs(Number(stereo.format.duration) - durationMs / 1000)).toBeLessThan(1);

      const left440 = bandLevel(out, "FL", 440);
      const left880 = bandLevel(out, "FL", 880);
      const right440 = bandLevel(out, "FR", 440);
      const right880 = bandLevel(out, "FR", 880);
      expect(left440).toBeGreaterThan(left880 + 10);
      expect(right880).toBeGreaterThan(right440 + 10);
      expect(left440).toBeGreaterThan(-40); // real signal, not two silent channels
      expect(right880).toBeGreaterThan(-40);

      // mono: one channel carrying both voices
      const mono = await mergeRecording(manifest!, { root, ffmpegPath: ffmpeg!, ffprobePath: ffprobe!, maxDurationMs: 7_200_000, channels: "mono" });
      expect(mono.result).toBe("STORED");
      expect(probe(out).streams[0]).toMatchObject({ codec_name: "opus", channels: 1 });
      expect(bandLevel(out, "c0", 440)).toBeGreaterThan(-40);
      expect(bandLevel(out, "c0", 880)).toBeGreaterThan(-40);

      // blend: both voices in both ears, each louder on its own side (0.7 vs 0.3 ≈ 7.4 dB)
      const blend = await mergeRecording(manifest!, { root, ffmpegPath: ffmpeg!, ffprobePath: ffprobe!, maxDurationMs: 7_200_000, channels: "blend" });
      expect(blend.result).toBe("STORED");
      expect(probe(out).streams[0]).toMatchObject({ codec_name: "opus", channels: 2 });
      expect(bandLevel(out, "FL", 440)).toBeGreaterThan(bandLevel(out, "FL", 880) + 4);
      expect(bandLevel(out, "FR", 880)).toBeGreaterThan(bandLevel(out, "FR", 440) + 4);
      expect(bandLevel(out, "FL", 880)).toBeGreaterThan(-40);
      expect(bandLevel(out, "FR", 440)).toBeGreaterThan(-40);
    },
    60_000,
  );

  test("a second open of the same call: same consent resumes (after a crash), another consent is refused", async () => {
    const first = await openRoomRecording({ callUuid: "REC-RESUME", consentId: 5, root, router, maxDurationMs: 60_000, clock: Date.now, log: quiet });
    if (!first.ok) throw new Error("not opened");
    // Simulated crash: the process never stops this recording, the manifest stays RECORDING.
    const again = await openRoomRecording({ callUuid: "REC-RESUME", consentId: 5, root, router, maxDurationMs: 60_000, clock: Date.now, log: quiet });
    expect(again.ok && again.resumed).toBe(true);
    if (again.ok) expect(again.recording.startedAt.getTime()).toBe(first.recording.startedAt.getTime());
    const other = await openRoomRecording({ callUuid: "REC-RESUME", consentId: 6, root, router, maxDurationMs: 60_000, clock: Date.now, log: quiet });
    expect(other).toEqual({ ok: false, reason: "OTHER_CONSENT" });
    if (again.ok) await again.recording.stop();
    const busy = await openRoomRecording({ callUuid: "REC-RESUME", consentId: 5, root, router, maxDurationMs: 60_000, clock: Date.now, log: quiet });
    expect(busy).toEqual({ ok: false, reason: "BUSY" });
  });

  test("packets after the max duration are not written and the recording is marked truncated", async () => {
    let now = Date.now();
    const opened = await openRoomRecording({ callUuid: "REC-CAP", consentId: 9, root, router, maxDurationMs: 600, clock: () => now, log: quiet });
    if (!opened.ok) throw new Error("not opened");
    const src = await sineProducer(440, 1.5, 4444);
    await opened.recording.attach("CALLER", src.producer.id);
    await Bun.sleep(300);
    now += 10_000; // past the cap
    await src.done();
    const packets = opened.recording.view().legs.find((l) => l.role === "CALLER")!.packets;
    expect(packets).toBeGreaterThan(0);
    expect(packets).toBeLessThan(40);
    await opened.recording.stop();
    expect((await readManifest(root, "REC-CAP"))!.truncated).toBe(true);
    src.transport.close();
  });

  test("a disk error marks the leg failed, closes the file, flags the manifest degraded; the live producer is unaffected", async () => {
    let ended = 0;
    const opened = await openRoomRecording({
      callUuid: "REC-DISK",
      consentId: 3,
      root,
      router,
      maxDurationMs: 60_000,
      clock: Date.now,
      log: quiet,
      openSink: () => ({
        write: () => {
          throw new Error("ENOSPC");
        },
        flush: () => 0,
        end: () => {
          ended++;
          return 0;
        },
      }),
    });
    if (!opened.ok) throw new Error("not opened");
    const src = await sineProducer(440, 0.5, 5555);
    await opened.recording.attach("CALLER", src.producer.id);
    await src.done();
    expect(src.producer.closed).toBe(false);
    expect(opened.recording.view().legs.find((l) => l.role === "CALLER")!.packets).toBe(0);
    expect(ended).toBe(1); // the sink is released even though writing failed
    await opened.recording.stop();
    expect((await readManifest(root, "REC-DISK"))!.degraded).toBe(true);
    src.transport.close();
  });
});
