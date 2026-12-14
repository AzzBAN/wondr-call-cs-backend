// Recording outbox: merge → deliver to the backend → delete. State lives in manifest.json, so a restart resumes.
// Runs detached from the rooms. Clock, timers and fetch are injected so tests are fast and deterministic.
import { join } from "node:path";
import type { SfuLog } from "../media";
import { listRecordingDirs, MERGED_FILE, readManifest, recordingDir, removeRecordingDir, writeManifest, type Manifest } from "./manifest";
import type { MergeResult } from "./merge";

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
export type Timers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

export type RoomStatus = "absent" | "open" | "recording";

export type RecordingOutboxOptions = {
  root: string;
  /** SFU_BACKEND_URL. */
  backendUrl: string;
  /** SFU_WEBHOOK_KEY, sent as X-Api-Key. */
  webhookKey: string;
  merge(manifest: Manifest): Promise<MergeResult>;
  /** Whether the call's room exists again (and records again) in this process. */
  roomStatus(callUuid: string): RoomStatus;
  /** SFU_RECORDING_ORPHAN_MS: how long a RECORDING left by a crash waits for its room to be re-armed. */
  orphanMs: number;
  log: SfuLog;
  clock?: () => number;
  fetch?: FetchFn;
  timers?: Timers;
  /** Default 5 s, doubling up to maxBackoffMs. */
  initialBackoffMs?: number;
  /** Default 10 min. */
  maxBackoffMs?: number;
  /** Default 24 h after the first attempt. */
  giveUpMs?: number;
  /** Per request. Default 2 min. */
  requestTimeoutMs?: number;
};

export type RecordingOutbox = {
  /** A recording stopped (manifest is MERGING): merge and deliver it. */
  submit(callUuid: string): void;
  /** Startup scan of SFU_RECORDING_DIR. */
  resume(): Promise<void>;
  /** Recordings not yet delivered nor given up. */
  pending(): number;
  /** Resolves when no job is running (scheduled retries may remain). For tests and shutdown. */
  idle(): Promise<void>;
  /** Cancels scheduled retries (they resume on the next start). */
  close(): void;
};

const DAY_MS = 24 * 60 * 60_000;
const REASON_MAX = 200;

type Outcome = "delivered" | "retry" | { rejected: string };

const realTimers: Timers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export function createRecordingOutbox(opts: RecordingOutboxOptions): RecordingOutbox {
  const { root, log } = opts;
  const clock = opts.clock ?? Date.now;
  const fetchFn: FetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
  const timers = opts.timers ?? realTimers;
  const initialBackoff = opts.initialBackoffMs ?? 5_000;
  const maxBackoff = opts.maxBackoffMs ?? 10 * 60_000;
  const giveUpMs = opts.giveUpMs ?? DAY_MS;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 2 * 60_000;
  const base = opts.backendUrl.replace(/\/+$/, "");

  /** uuid → job: running now, or waiting on a timer. */
  const jobs = new Map<string, { timer: unknown; running: Promise<void> | null; again: boolean }>();
  let closed = false;
  // One merge at a time: ffmpeg is CPU-heavy and must not starve the media workers.
  let mergeChain: Promise<unknown> = Promise.resolve();

  const ingestUrl = (uuid: string) => `${base}/internal/sfu/recordings/${encodeURIComponent(uuid)}`;

  function schedule(uuid: string, delayMs: number) {
    if (closed) return;
    const job = jobs.get(uuid) ?? { timer: null, running: null, again: false };
    jobs.set(uuid, job);
    if (job.timer !== null) timers.clear(job.timer);
    job.timer = timers.set(() => {
      job.timer = null;
      start(uuid);
    }, delayMs);
  }

  function start(uuid: string) {
    if (closed) return;
    const job = jobs.get(uuid) ?? { timer: null, running: null, again: false };
    jobs.set(uuid, job);
    if (job.timer !== null) {
      timers.clear(job.timer);
      job.timer = null;
    }
    if (job.running) {
      job.again = true;
      return;
    }
    job.running = runJob(uuid)
      .catch((err) => log.error(`recording outbox error: ${err instanceof Error ? err.message : "error"}`))
      .finally(() => {
        job.running = null;
        if (job.again) {
          job.again = false;
          start(uuid);
        } else if (job.timer === null) {
          jobs.delete(uuid);
        }
      });
  }

  const save = (m: Manifest) => writeManifest(root, m);

  async function runJob(uuid: string): Promise<void> {
    for (;;) {
      const m = await readManifest(root, uuid);
      if (!m) return;
      switch (m.state) {
        case "RECORDING": {
          const status = opts.roomStatus(uuid);
          if (status === "recording") return; // re-armed: the room owns it again
          if (status === "open") {
            schedule(uuid, opts.orphanMs); // the call is live again; a re-arm may still come
            return;
          }
          m.state = "MERGING";
          m.stoppedAt = await lastWrite(m);
          await save(m);
          log.warn("recording orphaned by a restart: merging what was saved");
          continue;
        }
        case "MERGING": {
          const run = mergeChain.then(() => opts.merge(m));
          mergeChain = run.catch(() => undefined);
          let r: MergeResult;
          try {
            r = await run;
          } catch (err) {
            r = { result: "FAILED", reason: `merge error: ${err instanceof Error ? err.name : "error"}` };
          }
          if (r.result === "FAILED") {
            m.state = "FAILED";
            m.reason = r.reason.slice(0, REASON_MAX);
            m.notifyFailure = true;
            log.error(`recording merge failed: ${m.reason}`);
          } else {
            m.state = "READY";
            m.result = r.result;
            if (r.result === "STORED") {
              m.durationSec = r.durationSec;
              m.sha256 = r.sha256;
              m.sizeBytes = r.sizeBytes;
            }
          }
          await save(m);
          continue;
        }
        case "READY": {
          const outcome = m.result === "EMPTY" ? await sendFailure(m, "EMPTY", "no audio was recorded") : await sendRecording(m);
          if (outcome === "delivered") {
            await removeRecordingDir(root, uuid);
            return;
          }
          if (outcome === "retry") return retryLater(m);
          m.state = "FAILED";
          m.reason = outcome.rejected.slice(0, REASON_MAX);
          // A rejected file is reported as FAILED; a rejected EMPTY notice has nothing left to say.
          m.notifyFailure = m.result === "STORED";
          log.error(`recording delivery rejected: ${m.reason}`);
          await save(m);
          continue;
        }
        case "FAILED": {
          if (!m.notifyFailure) return; // files kept for manual recovery
          const outcome = await sendFailure(m, "FAILED", m.reason ?? "recording failed");
          if (outcome === "retry") return retryLater(m);
          if (outcome !== "delivered") log.error(`recording failure notice rejected: ${outcome.rejected}`);
          m.notifyFailure = false;
          await save(m);
          return;
        }
        case "DELIVERED":
          await removeRecordingDir(root, uuid);
          return;
      }
    }
  }

  /** stoppedAt for a recording whose process died: the last time a segment file was written. */
  async function lastWrite(m: Manifest): Promise<string> {
    const startedMs = Date.parse(m.startedAt);
    let last = startedMs;
    for (const s of m.segments) {
      const f = Bun.file(join(recordingDir(root, m.callUuid), s.file));
      if (await f.exists()) last = Math.max(last, f.lastModified);
    }
    return new Date(last > startedMs ? last : startedMs + 1000).toISOString();
  }

  async function retryLater(m: Manifest): Promise<void> {
    const now = clock();
    if (m.firstAttemptAt !== null && now - m.firstAttemptAt >= giveUpMs) {
      m.state = "FAILED";
      m.reason = "delivery gave up after 24 h";
      m.notifyFailure = false;
      await save(m);
      log.error("recording delivery gave up after 24 h; files kept for manual recovery");
      return;
    }
    await save(m);
    schedule(m.callUuid, Math.min(initialBackoff * 2 ** Math.max(0, m.attempts - 1), maxBackoff));
  }

  async function post(m: Manifest, url: string, init: RequestInit): Promise<{ status: number; text: string } | null> {
    m.attempts++;
    m.firstAttemptAt ??= clock();
    await save(m);
    try {
      const res = await fetchFn(url, { ...init, method: "POST", signal: AbortSignal.timeout(requestTimeoutMs) });
      return { status: res.status, text: await res.text().catch(() => "") };
    } catch {
      return null;
    }
  }

  function classify(r: { status: number } | null, sameChecksum = false): Outcome {
    if (r === null || r.status >= 500) return "retry";
    if (r.status >= 200 && r.status < 300) return "delivered";
    if (r.status === 409 && sameChecksum) return "delivered";
    return { rejected: `backend answered ${r.status}` };
  }

  async function sendRecording(m: Manifest): Promise<Outcome> {
    const file = Bun.file(join(recordingDir(root, m.callUuid), MERGED_FILE));
    if (!(await file.exists()) || !m.sha256 || !m.stoppedAt || !m.durationSec) {
      return { rejected: "merged file missing" };
    }
    const headers: Record<string, string> = {
      "X-Api-Key": opts.webhookKey,
      "Content-Type": "audio/ogg;codecs=opus",
      "X-Recording-Consent-Id": String(m.consentId),
      "X-Recording-Started-At": m.startedAt,
      "X-Recording-Stopped-At": m.stoppedAt,
      "X-Recording-Duration-Sec": String(m.durationSec),
      "X-Recording-Sha256": m.sha256,
    };
    if (m.truncated) headers["X-Recording-Truncated"] = "1";
    const r = await post(m, ingestUrl(m.callUuid), { headers, body: file });
    // A 409 that names our checksum means this very file is already stored (an earlier attempt's reply was lost).
    return classify(r, r?.status === 409 && r.text.includes(m.sha256));
  }

  async function sendFailure(m: Manifest, result: "EMPTY" | "FAILED", reason: string): Promise<Outcome> {
    const r = await post(m, `${ingestUrl(m.callUuid)}/failed`, {
      headers: { "X-Api-Key": opts.webhookKey, "Content-Type": "application/json" },
      body: JSON.stringify({ consentId: m.consentId, result, reason: reason.slice(0, REASON_MAX) }),
    });
    return classify(r);
  }

  return {
    submit: (uuid) => start(uuid),

    async resume() {
      for (const uuid of await listRecordingDirs(root)) {
        const m = await readManifest(root, uuid);
        if (!m) {
          log.warn("recording directory without a readable manifest skipped");
          continue;
        }
        if (m.state === "RECORDING") schedule(uuid, opts.orphanMs);
        else if (m.state === "FAILED" && !m.notifyFailure) continue;
        else start(uuid);
      }
    },

    pending: () => jobs.size,

    async idle() {
      for (;;) {
        const running = [...jobs.values()].map((j) => j.running).filter((p): p is Promise<void> => p !== null);
        if (running.length === 0) return;
        await Promise.all(running);
      }
    },

    close() {
      closed = true;
      for (const job of jobs.values()) {
        if (job.timer !== null) timers.clear(job.timer);
        job.timer = null;
      }
    },
  };
}
