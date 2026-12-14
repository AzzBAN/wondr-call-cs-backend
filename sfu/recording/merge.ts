// Offline merge: every segment placed at its wall-clock offset, one Ogg Opus file in the configured layout
// (stereo: caller = left, agent = right; mono: both mixed; blend: stereo with each voice 70/30 in both ears).
// Runs ffmpeg as a child process (nice'd, with a timeout), never on a room's queue.
import { rename, stat } from "node:fs/promises";
import { join } from "node:path";
import type { MediaRole } from "../media";
import { errorLabel } from "./errors";
import { MERGED_FILE, recordingDir, type Manifest, type SegmentInfo } from "./manifest";

export type SpawnedProcess = {
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  kill(): void;
};
export type SpawnFn = (cmd: string[]) => SpawnedProcess;

export const defaultSpawn: SpawnFn = (cmd) => Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });

/** Channel layout of the merged file (SFU_RECORDING_CHANNELS). */
export const RECORDING_CHANNELS = ["stereo", "mono", "blend"] as const;
export type RecordingChannels = (typeof RECORDING_CHANNELS)[number];

export type MergeResult =
  | { result: "STORED"; durationSec: number; sha256: string; sizeBytes: number }
  | { result: "EMPTY" }
  /** Deterministic: ffmpeg rejected these segments. Not retried. */
  | { result: "FAILED"; reason: string }
  /** Transient: timeout, process could not start, disk/IO error. The outbox retries with backoff. */
  | { result: "RETRY"; reason: string };

export type MergeOptions = {
  root: string;
  ffmpegPath: string;
  /** Default: ffprobe next to ffmpeg. */
  ffprobePath?: string;
  /** Recording length cap (SFU_RECORDING_MAX_SEC). */
  maxDurationMs: number;
  spawn?: SpawnFn;
  /** Default mergeTimeoutMs(D). */
  timeoutMs?: number;
  /** Output layout. Default "stereo". */
  channels?: RecordingChannels;
  /** Run ffmpeg under `nice -n 10`. Default true. */
  nice?: boolean;
  log?: { warn(message: string): void };
};

const STDERR_LIMIT = 4096;
/** Mixed layouts sum two voices: keep over-talk from clipping. No auto-level, so single speakers keep their level. */
const LIMITER = "alimiter=limit=0.95:level=false";
const STEREO_JOIN = "join=inputs=2:channel_layout=stereo:map=0.0-FL|1.0-FR";
const BLEND_PAN = "pan=stereo|FL=0.7*FL+0.3*FR|FR=0.3*FL+0.7*FR";
const MIN_TIMEOUT_MS = 2 * 60_000;

/** ffmpeg time budget for a recording of `durationMs`: 2 min, or D/20 for long calls (2 h → 6 min). */
export const mergeTimeoutMs = (durationMs: number) => Math.max(MIN_TIMEOUT_MS, Math.ceil(durationMs / 20));
const ROLES: readonly MediaRole[] = ["CALLER", "AGENT"];
const LABEL: Record<MediaRole, string> = { CALLER: "caller", AGENT: "agent" };

export const ffprobeNextTo = (ffmpegPath: string) => ffmpegPath.replace(/ffmpeg(\.exe)?$/, "ffprobe$1");

type RunResult = { code: number; timedOut: boolean; spawnFailed: boolean; stdout: string; stderr: string };

/** Keeps only the last `limit` bytes of a stream. */
async function tail(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
  let kept = new Uint8Array(0);
  const reader = stream.getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    const joined = new Uint8Array(kept.length + chunk.length);
    joined.set(kept);
    joined.set(chunk, kept.length);
    kept = joined.length > limit ? joined.slice(joined.length - limit) : joined;
  }
  return new TextDecoder().decode(kept);
}

async function run(spawn: SpawnFn, cmd: string[], timeoutMs: number): Promise<RunResult> {
  let proc: SpawnedProcess;
  try {
    proc = spawn(cmd);
  } catch {
    return { code: -1, timedOut: false, spawnFailed: true, stdout: "", stderr: "" };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  try {
    const [code, stdout, stderr] = await Promise.all([proc.exited, tail(proc.stdout, STDERR_LIMIT), tail(proc.stderr, STDERR_LIMIT)]);
    return { code, timedOut, spawnFailed: false, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/** true when `<ffmpegPath> -version` runs. */
export async function checkFfmpeg(ffmpegPath: string, spawn: SpawnFn = defaultSpawn): Promise<boolean> {
  const r = await run(spawn, [ffmpegPath, "-version"], 10_000);
  return r.code === 0;
}

type PlacedSegment = SegmentInfo & { offsetMs: number };

/** The ffmpeg arguments (without the binary) for a merge of these segments into `output`. */
export function buildMergeArgs(
  dir: string,
  segments: PlacedSegment[],
  durationMs: number,
  output: string,
  channels: RecordingChannels = "stereo",
): string[] {
  const inputs: string[] = [];
  const filters: string[] = [];
  let index = 0;
  for (const role of ROLES) {
    const mine = segments.filter((s) => s.role === role).sort((a, b) => a.startedAtMs - b.startedAtMs);
    const labels: string[] = [];
    for (const seg of mine) {
      inputs.push("-i", join(dir, seg.file));
      const label = `s${index}`;
      filters.push(`[${index}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono,adelay=${seg.offsetMs}:all=1[${label}]`);
      labels.push(`[${label}]`);
      index++;
    }
    const out = `[${LABEL[role]}]`;
    if (labels.length === 0) filters.push(`anullsrc=r=48000:cl=mono${out}`);
    else if (labels.length === 1) filters.push(`${labels[0]}apad${out}`);
    else filters.push(`${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest,apad${out}`);
  }
  const seconds = (durationMs / 1000).toFixed(3);
  const tailFilter = {
    stereo: STEREO_JOIN,
    mono: `amix=inputs=2:normalize=0:duration=longest,${LIMITER}`,
    blend: `${STEREO_JOIN},${BLEND_PAN},${LIMITER}`,
  }[channels];
  filters.push(`[caller][agent]${tailFilter},apad=whole_dur=${seconds}[out]`);
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    ...inputs,
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[out]",
    "-t",
    seconds,
    ...(channels === "mono" ? ["-ac", "1"] : []),
    "-c:a",
    "libopus",
    "-b:a",
    "48k",
    "-application",
    "voip",
    "-f",
    "ogg",
    output,
  ];
}

async function nonEmpty(path: string): Promise<boolean> {
  try {
    return (await stat(path)).size > 0;
  } catch {
    return false;
  }
}

export async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  const reader = Bun.file(path).stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    hasher.update(value);
  }
  return hasher.digest("hex");
}

/**
 * Merges the manifest's segments into `merged.ogg`. Never throws: a deterministic ffmpeg failure is FAILED,
 * anything transient (timeout, spawn or disk error) is RETRY.
 */
export async function mergeRecording(manifest: Manifest, opts: MergeOptions): Promise<MergeResult> {
  try {
    return await merge(manifest, opts);
  } catch (err) {
    return { result: "RETRY", reason: `merge I/O error (${errorLabel(err)})` };
  }
}

async function merge(manifest: Manifest, opts: MergeOptions): Promise<MergeResult> {
  const spawn = opts.spawn ?? defaultSpawn;
  const dir = recordingDir(opts.root, manifest.callUuid);
  const startedMs = Date.parse(manifest.startedAt);
  const stoppedMs = manifest.stoppedAt ? Date.parse(manifest.stoppedAt) : startedMs;
  const durationMs = Math.min(Math.max(stoppedMs - startedMs, 0), opts.maxDurationMs);

  const placed: PlacedSegment[] = [];
  for (const seg of manifest.segments) {
    const offsetMs = Math.max(0, seg.startedAtMs - startedMs);
    if (offsetMs >= durationMs) continue;
    if (!(await nonEmpty(join(dir, seg.file)))) continue;
    placed.push({ ...seg, offsetMs });
  }
  if (placed.length === 0) return { result: "EMPTY" };

  const output = join(dir, MERGED_FILE);
  const partial = `${output}.part`;
  const args = buildMergeArgs(dir, placed, durationMs, partial, opts.channels);
  const cmd = opts.nice === false ? [opts.ffmpegPath, ...args] : ["nice", "-n", "10", opts.ffmpegPath, ...args];
  const r = await run(spawn, cmd, opts.timeoutMs ?? mergeTimeoutMs(durationMs));
  if (r.timedOut) return { result: "RETRY", reason: "ffmpeg merge timed out" };
  if (r.spawnFailed) return { result: "RETRY", reason: "ffmpeg could not be started" };
  if (r.code !== 0) {
    // stderr can name this call's files: strip the directory before it reaches the log.
    const detail = r.stderr.split(dir).join("<rec>").trim().split("\n").slice(-3).join(" | ");
    opts.log?.warn(`ffmpeg merge failed (exit ${r.code}): ${detail.slice(-500)}`);
    return { result: "FAILED", reason: `ffmpeg merge failed (exit ${r.code})` };
  }
  await rename(partial, output);

  const fallbackSec = Math.max(1, Math.round(durationMs / 1000));
  let durationSec = fallbackSec;
  const probe = await run(
    spawn,
    [opts.ffprobePath ?? ffprobeNextTo(opts.ffmpegPath), "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", output],
    30_000,
  );
  const probed = Number.parseFloat(probe.stdout.trim());
  if (probe.code === 0 && Number.isFinite(probed) && probed > 0) durationSec = Math.max(1, Math.round(probed));

  const { size } = await stat(output);
  return { result: "STORED", durationSec, sha256: await sha256File(output), sizeBytes: size };
}
