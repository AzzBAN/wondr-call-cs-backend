import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newManifest, recordingDir, type Manifest } from "../../../sfu/recording/manifest";
import {
  buildMergeArgs,
  checkFfmpeg,
  ffprobeNextTo,
  mergeRecording,
  mergeTimeoutMs,
  type RecordingChannels,
  type SpawnFn,
} from "../../../sfu/recording/merge";

const T0 = Date.parse("2026-12-14T03:00:00Z");

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "merge-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const stream = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      if (text) c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });

/** A fake spawn: records the commands; `behave` decides exit code/output, and may write the output file. */
function fakeSpawn(behave: (cmd: string[]) => { code: number; stdout?: string; stderr?: string; hang?: boolean }) {
  const calls: string[][] = [];
  const spawn: SpawnFn = (cmd) => {
    calls.push(cmd);
    const b = behave(cmd);
    const exited = Promise.withResolvers<number>();
    if (!b.hang) exited.resolve(b.code);
    return { exited: exited.promise, stdout: stream(b.stdout ?? ""), stderr: stream(b.stderr ?? ""), kill: () => exited.resolve(137) };
  };
  return { spawn, calls };
}

async function manifestWith(segments: { role: "CALLER" | "AGENT"; offsetMs: number }[], durationMs = 10_000): Promise<Manifest> {
  const m: Manifest = {
    ...newManifest("CALL-M", 1, new Date(T0)),
    state: "MERGING",
    stoppedAt: new Date(T0 + durationMs).toISOString(),
    segments: segments.map((s) => ({ role: s.role, file: `${s.role}-${T0 + s.offsetMs}.ogg`, startedAtMs: T0 + s.offsetMs })),
  };
  for (const s of m.segments) await Bun.write(join(recordingDir(root, m.callUuid), s.file), new Uint8Array([1, 2, 3]));
  return m;
}

describe("buildMergeArgs", () => {
  test("adelay per segment at its offset, amix per role, caller left / agent right, -t D, Opus voip 48k", () => {
    const args = buildMergeArgs(
      "/rec/X",
      [
        { role: "AGENT", file: "AGENT-2.ogg", startedAtMs: 2, offsetMs: 250 },
        { role: "CALLER", file: "CALLER-5.ogg", startedAtMs: 5, offsetMs: 4000 },
        { role: "CALLER", file: "CALLER-1.ogg", startedAtMs: 1, offsetMs: 0 },
      ],
      12_345,
      "/rec/X/out.ogg",
    );
    const inputs = args.flatMap((a, i) => (a === "-i" ? [args[i + 1]] : []));
    expect(inputs).toEqual(["/rec/X/CALLER-1.ogg", "/rec/X/CALLER-5.ogg", "/rec/X/AGENT-2.ogg"]);
    const graph = args[args.indexOf("-filter_complex") + 1]!;
    expect(graph).toContain("[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono,adelay=0:all=1[s0]");
    expect(graph).toContain("adelay=4000:all=1[s1]");
    expect(graph).toContain("[2:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono,adelay=250:all=1[s2]");
    expect(graph).toContain("[s0][s1]amix=inputs=2:normalize=0:duration=longest,apad[caller]");
    expect(graph).toContain("[s2]apad[agent]");
    expect(graph).toContain("[caller][agent]join=inputs=2:channel_layout=stereo:map=0.0-FL|1.0-FR,apad=whole_dur=12.345[out]");
    expect(args.slice(args.indexOf("-map"))).toEqual(["-map", "[out]", "-t", "12.345", "-c:a", "libopus", "-b:a", "48k", "-application", "voip", "-f", "ogg", "/rec/X/out.ogg"]);
    expect(args.slice(0, 5)).toEqual(["-nostdin", "-hide_banner", "-loglevel", "error", "-y"]);
  });

  const SEGS = [
    { role: "AGENT" as const, file: "AGENT-2.ogg", startedAtMs: 2, offsetMs: 250 },
    { role: "CALLER" as const, file: "CALLER-5.ogg", startedAtMs: 5, offsetMs: 4000 },
    { role: "CALLER" as const, file: "CALLER-1.ogg", startedAtMs: 1, offsetMs: 0 },
  ];
  const graphOf = (a: string[]) => a[a.indexOf("-filter_complex") + 1]!;
  const argsFor = (channels?: RecordingChannels) => buildMergeArgs("/rec/X", SEGS, 12_345, "/rec/X/out.ogg", channels);

  test("stereo is the default layout and has no limiter", () => {
    expect(argsFor("stereo")).toEqual(argsFor());
    expect(graphOf(argsFor())).not.toContain("alimiter");
  });

  test("mono sums both roles into one limited channel, written with -ac 1", () => {
    const args = argsFor("mono");
    expect(graphOf(args)).toContain(
      "[caller][agent]amix=inputs=2:normalize=0:duration=longest,alimiter=limit=0.95:level=false,apad=whole_dur=12.345[out]",
    );
    expect(graphOf(args)).not.toContain("join=");
    expect(args.slice(args.indexOf("-map"))).toEqual([
      "-map", "[out]", "-t", "12.345", "-ac", "1", "-c:a", "libopus", "-b:a", "48k", "-application", "voip", "-f", "ogg", "/rec/X/out.ogg",
    ]);
  });

  test("blend joins to stereo, then pans each voice 70/30 and limits", () => {
    const args = argsFor("blend");
    expect(graphOf(args)).toContain(
      "[caller][agent]join=inputs=2:channel_layout=stereo:map=0.0-FL|1.0-FR,pan=stereo|FL=0.7*FL+0.3*FR|FR=0.3*FL+0.7*FR,alimiter=limit=0.95:level=false,apad=whole_dur=12.345[out]",
    );
    expect(args).not.toContain("-ac");
  });

  test("mono with only one role recorded still mixes in silence for the other", () => {
    const g = graphOf(buildMergeArgs("/r", [{ role: "AGENT", file: "AGENT-1.ogg", startedAtMs: 1, offsetMs: 0 }], 1000, "/r/o.ogg", "mono"));
    expect(g).toContain("anullsrc=r=48000:cl=mono[caller]");
    expect(g).toContain("[caller][agent]amix=inputs=2");
  });

  test("a role without segments is silence (anullsrc)", () => {
    const graph = buildMergeArgs("/r", [{ role: "AGENT", file: "AGENT-1.ogg", startedAtMs: 1, offsetMs: 0 }], 1000, "/r/o.ogg");
    expect(graph[graph.indexOf("-filter_complex") + 1]).toContain("anullsrc=r=48000:cl=mono[caller]");
  });
});

describe("mergeRecording", () => {
  test("no segment for either role (or only empty/missing files) → EMPTY, ffmpeg never runs", async () => {
    const { spawn, calls } = fakeSpawn(() => ({ code: 0 }));
    expect(await mergeRecording(await manifestWith([]), { root, ffmpegPath: "ffmpeg", maxDurationMs: 60_000, spawn })).toEqual({ result: "EMPTY" });
    const m = await manifestWith([{ role: "CALLER", offsetMs: 0 }]);
    await Bun.write(join(recordingDir(root, m.callUuid), m.segments[0]!.file), new Uint8Array(0));
    m.segments.push({ role: "AGENT", file: "AGENT-404.ogg", startedAtMs: T0 });
    expect(await mergeRecording(m, { root, ffmpegPath: "ffmpeg", maxDurationMs: 60_000, spawn })).toEqual({ result: "EMPTY" });
    expect(calls).toEqual([]);
  });

  test("runs under nice, writes merged.ogg via a .part file, probes the duration and hashes the file", async () => {
    const m = await manifestWith([{ role: "CALLER", offsetMs: 0 }], 9_600);
    const { spawn, calls } = fakeSpawn((cmd) => {
      if (cmd.includes("-filter_complex")) {
        writeFileSync(cmd[cmd.length - 1]!, "merged-bytes");
        return { code: 0 };
      }
      return { code: 0, stdout: "9.62\n" };
    });
    const r = await mergeRecording(m, { root, ffmpegPath: "/opt/bin/ffmpeg", maxDurationMs: 60_000, spawn });
    expect(r).toEqual({
      result: "STORED",
      durationSec: 10,
      sizeBytes: "merged-bytes".length,
      sha256: new Bun.CryptoHasher("sha256").update("merged-bytes").digest("hex"),
    });
    expect(calls[0]!.slice(0, 4)).toEqual(["nice", "-n", "10", "/opt/bin/ffmpeg"]);
    expect(calls[0]![calls[0]!.length - 1]).toBe(join(recordingDir(root, "CALL-M"), "merged.ogg.part"));
    expect(calls[1]![0]).toBe("/opt/bin/ffprobe");
    expect(await Bun.file(join(recordingDir(root, "CALL-M"), "merged.ogg")).text()).toBe("merged-bytes");
  });

  test("the channels option reaches ffmpeg (mono → -ac 1; default stereo has none)", async () => {
    const m = await manifestWith([{ role: "CALLER", offsetMs: 0 }]);
    const behave = (cmd: string[]) => {
      if (cmd.includes("-filter_complex")) {
        writeFileSync(cmd[cmd.length - 1]!, "x");
        return { code: 0 };
      }
      return { code: 0, stdout: "10\n" };
    };
    const mono = fakeSpawn(behave);
    await mergeRecording(m, { root, ffmpegPath: "ffmpeg", maxDurationMs: 60_000, spawn: mono.spawn, channels: "mono" });
    expect(mono.calls[0]!.join(" ")).toContain("-ac 1");
    const stereo = fakeSpawn(behave);
    await mergeRecording(m, { root, ffmpegPath: "ffmpeg", maxDurationMs: 60_000, spawn: stereo.spawn });
    expect(stereo.calls[0]).not.toContain("-ac");
  });

  test("D is capped at the max duration; a failed ffprobe falls back to D", async () => {
    const m = await manifestWith([{ role: "AGENT", offsetMs: 0 }], 50_000);
    const { spawn, calls } = fakeSpawn((cmd) => {
      if (cmd.includes("-filter_complex")) {
        writeFileSync(cmd[cmd.length - 1]!, "x");
        return { code: 0 };
      }
      return { code: 1 };
    });
    const r = await mergeRecording(m, { root, ffmpegPath: "ffmpeg", maxDurationMs: 30_000, spawn, nice: false });
    expect(r).toMatchObject({ result: "STORED", durationSec: 30 });
    expect(calls[0]![0]).toBe("ffmpeg");
    expect(calls[0]![calls[0]!.indexOf("-t") + 1]).toBe("30.000");
  });

  test("ffmpeg failure → FAILED with a short reason; the log never carries the recording path", async () => {
    const m = await manifestWith([{ role: "CALLER", offsetMs: 0 }]);
    const dir = recordingDir(root, m.callUuid);
    const { spawn } = fakeSpawn(() => ({ code: 1, stderr: `${"noise ".repeat(2000)}\n${dir}/CALLER-1.ogg: Invalid data found` }));
    const warnings: string[] = [];
    const r = await mergeRecording(m, { root, ffmpegPath: "ffmpeg", maxDurationMs: 60_000, spawn, log: { warn: (w) => warnings.push(w) } });
    expect(r).toEqual({ result: "FAILED", reason: "ffmpeg merge failed (exit 1)" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("<rec>/CALLER-1.ogg: Invalid data found");
    expect(warnings[0]).not.toContain(root);
    expect(warnings[0]!.length).toBeLessThan(600);
  });

  test("transient failures are RETRY, not FAILED: hung ffmpeg killed at the timeout, spawn error, missing output (I/O)", async () => {
    const m = await manifestWith([{ role: "CALLER", offsetMs: 0 }]);
    const hung = fakeSpawn(() => ({ code: 0, hang: true }));
    expect(await mergeRecording(m, { root, ffmpegPath: "ffmpeg", maxDurationMs: 60_000, spawn: hung.spawn, timeoutMs: 30 })).toEqual({
      result: "RETRY",
      reason: "ffmpeg merge timed out",
    });
    const throwing: SpawnFn = () => {
      throw Object.assign(new Error(`spawn ${root}/x ENOENT`), { code: "ENOENT" });
    };
    expect(await mergeRecording(m, { root, ffmpegPath: "ffmpeg", maxDurationMs: 60_000, spawn: throwing })).toEqual({
      result: "RETRY",
      reason: "ffmpeg could not be started",
    });
    // ffmpeg "succeeded" but no output landed (disk full, volume gone): the rename fails → I/O error, retried.
    const noOutput = fakeSpawn(() => ({ code: 0 }));
    const r = await mergeRecording(m, { root, ffmpegPath: "ffmpeg", maxDurationMs: 60_000, spawn: noOutput.spawn });
    expect(r).toEqual({ result: "RETRY", reason: "merge I/O error (ENOENT)" });
    expect(JSON.stringify(r)).not.toContain(root);
  });

  test("the timeout grows with the recording: 2 min minimum, D/20 above (2 h → 6 min)", () => {
    expect(mergeTimeoutMs(0)).toBe(120_000);
    expect(mergeTimeoutMs(600_000)).toBe(120_000);
    expect(mergeTimeoutMs(7_200_000)).toBe(360_000);
    expect(mergeTimeoutMs(3_600_001)).toBe(180_001);
  });

  test("checkFfmpeg and ffprobeNextTo", async () => {
    expect(await checkFfmpeg("ffmpeg", fakeSpawn(() => ({ code: 0 })).spawn)).toBe(true);
    expect(await checkFfmpeg("ffmpeg", fakeSpawn(() => ({ code: 1 })).spawn)).toBe(false);
    const throwing: SpawnFn = () => {
      throw new Error("ENOENT");
    };
    expect(await checkFfmpeg("/nope/ffmpeg", throwing)).toBe(false);
    expect(ffprobeNextTo("ffmpeg")).toBe("ffprobe");
    expect(ffprobeNextTo("/usr/bin/ffmpeg")).toBe("/usr/bin/ffprobe");
    expect(ffprobeNextTo("C:/ff/ffmpeg.exe")).toBe("C:/ff/ffprobe.exe");
  });
});
