// rec/<callUuid>/manifest.json: the recording's durable state, so a crash or restart never loses a recording.
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { MediaRole } from "../media";

export type RecordingState = "RECORDING" | "MERGING" | "READY" | "DELIVERED" | "FAILED";

export type SegmentInfo = {
  role: MediaRole;
  /** File name inside the recording directory: `<ROLE>-<epochMs>.ogg`. */
  file: string;
  /** Arrival time of the first packet (epoch ms). */
  startedAtMs: number;
};

export type Manifest = {
  version: 1;
  callUuid: string;
  state: RecordingState;
  consentId: number;
  /** ISO-8601 UTC. */
  startedAt: string;
  stoppedAt: string | null;
  segments: SegmentInfo[];
  /** A leg hit SFU_RECORDING_MAX_SEC. */
  truncated: boolean;
  /** A leg stopped early on a disk error: the file misses audio. */
  degraded: boolean;
  /** Set by the merge. EMPTY = nothing was recorded (no file). */
  result: "STORED" | "EMPTY" | null;
  durationSec: number | null;
  sha256: string | null;
  sizeBytes: number | null;
  /** Delivery attempts so far (ingest or failure notice). */
  attempts: number;
  /** First delivery attempt (epoch ms): delivery gives up 24 h after it. */
  firstAttemptAt: number | null;
  /** Short reason for FAILED (no paths, no audio). */
  reason: string | null;
  /** FAILED and the backend has not been told yet. */
  notifyFailure: boolean;
};

export const MANIFEST_FILE = "manifest.json";
export const MERGED_FILE = "merged.ogg";

/** Call uuids are [0-9A-Za-z-]{1,26}; anything else in the directory is not ours. */
const UUID_DIR = /^[0-9A-Za-z-]{1,26}$/;

export function newManifest(callUuid: string, consentId: number, startedAt: Date): Manifest {
  return {
    version: 1,
    callUuid,
    state: "RECORDING",
    consentId,
    startedAt: startedAt.toISOString(),
    stoppedAt: null,
    segments: [],
    truncated: false,
    degraded: false,
    result: null,
    durationSec: null,
    sha256: null,
    sizeBytes: null,
    attempts: 0,
    firstAttemptAt: null,
    reason: null,
    notifyFailure: false,
  };
}

export const recordingDir = (root: string, callUuid: string) => join(root, callUuid);

/** Plaintext audio: owner-only directories (applies to the root too when it is created here). */
export const DIR_MODE = 0o700;

export async function ensureRecordingDir(root: string, callUuid?: string): Promise<string> {
  const dir = callUuid === undefined ? root : recordingDir(root, callUuid);
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  return dir;
}

/** Atomic write: a crash leaves either the old or the new manifest, never half of one. */
export async function writeManifest(root: string, manifest: Manifest): Promise<void> {
  const dir = await ensureRecordingDir(root, manifest.callUuid);
  const path = join(dir, MANIFEST_FILE);
  const tmp = `${path}.tmp`;
  await Bun.write(tmp, JSON.stringify(manifest, null, 2));
  await rename(tmp, path);
}

/** null when the directory or manifest is missing or unreadable. */
export async function readManifest(root: string, callUuid: string): Promise<Manifest | null> {
  const file = Bun.file(join(recordingDir(root, callUuid), MANIFEST_FILE));
  try {
    if (!(await file.exists())) return null;
    const m = (await file.json()) as Manifest;
    if (m?.version !== 1 || m.callUuid !== callUuid || !Array.isArray(m.segments)) return null;
    return m;
  } catch {
    return null;
  }
}

/** Call uuids that have a recording directory under `root`. */
export async function listRecordingDirs(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && UUID_DIR.test(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
}

export async function removeRecordingDir(root: string, callUuid: string): Promise<void> {
  await rm(recordingDir(root, callUuid), { recursive: true, force: true });
}
