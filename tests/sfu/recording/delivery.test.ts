import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRecordingOutbox, type RecordingOutbox, type RoomStatus } from "../../../sfu/recording/delivery";
import { MERGED_FILE, newManifest, readManifest, recordingDir, writeManifest, type Manifest } from "../../../sfu/recording/manifest";
import type { MergeResult } from "../../../sfu/recording/merge";

const KEY = "webhook-key-0123456789";
const AUDIO = new Uint8Array(4096).map((_, i) => (i * 7) & 0xff);
const SHA = new Bun.CryptoHasher("sha256").update(AUDIO).digest("hex");

type Received = { method: string; path: string; headers: Record<string, string>; body: Uint8Array };

let backend: ReturnType<typeof Bun.serve>;
let received: Received[] = [];
/** Next responses, in order; when empty, 201. */
let replies: (number | { status: number; body: string })[] = [];

beforeAll(() => {
  backend = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      received.push({
        method: req.method,
        path: url.pathname,
        headers: req.headers.toJSON(),
        body: new Uint8Array(await req.arrayBuffer()),
      });
      const next = replies.shift() ?? 201;
      const r = typeof next === "number" ? { status: next, body: "{}" } : next;
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json" } });
    },
  });
});
afterAll(() => backend.stop(true));

let root = "";
let now = 0;
let timers: { fn: () => void; ms: number; id: number }[] = [];
let delays: number[] = [];
let logs: { level: string; message: string }[] = [];
let merges: string[] = [];
let mergeResult: (m: Manifest) => Promise<MergeResult>;
let status: RoomStatus = "absent";
let outbox: RecordingOutbox;
const outboxes: RecordingOutbox[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "outbox-"));
  now = Date.parse("2026-12-14T03:00:00Z");
  timers = [];
  delays = [];
  logs = [];
  merges = [];
  received = [];
  replies = [];
  status = "absent";
  mergeResult = async (m) => {
    await Bun.write(join(recordingDir(root, m.callUuid), MERGED_FILE), AUDIO);
    return { result: "STORED", durationSec: 12, sha256: SHA, sizeBytes: AUDIO.length };
  };
  outbox = makeOutbox();
});

afterEach(async () => {
  for (const o of outboxes.splice(0)) o.close();
  await rm(root, { recursive: true, force: true });
});

function makeOutbox(backendUrl = `http://127.0.0.1:${backend.port}/`) {
  let nextId = 0;
  const o = createRecordingOutbox({
    root,
    backendUrl,
    webhookKey: KEY,
    orphanMs: 120_000,
    roomStatus: () => status,
    merge: (m) => {
      merges.push(m.callUuid);
      return mergeResult(m);
    },
    log: {
      info: (message) => logs.push({ level: "info", message }),
      warn: (message) => logs.push({ level: "warn", message }),
      error: (message) => logs.push({ level: "error", message }),
    },
    clock: () => now,
    timers: {
      set: (fn, ms) => {
        const id = ++nextId;
        timers.push({ fn, ms, id });
        delays.push(ms);
        return id;
      },
      clear: (h) => {
        timers = timers.filter((t) => t.id !== h);
      },
    },
  });
  outboxes.push(o);
  return o;
}

/** Fires every scheduled timer after advancing the clock by its delay, then waits for the jobs. */
async function fireTimers(o = outbox) {
  const due = timers.splice(0);
  for (const t of due) {
    now += t.ms;
    t.fn();
  }
  await o.idle();
}

async function stoppedRecording(uuid: string, patch: Partial<Manifest> = {}): Promise<Manifest> {
  const m: Manifest = {
    ...newManifest(uuid, 77, new Date("2026-12-14T02:59:00Z")),
    state: "MERGING",
    stoppedAt: "2026-12-14T02:59:12.000Z",
    segments: [{ role: "CALLER", file: "CALLER-1.ogg", startedAtMs: Date.parse("2026-12-14T02:59:00Z") }],
    ...patch,
  };
  await writeManifest(root, m);
  await Bun.write(join(recordingDir(root, uuid), "CALLER-1.ogg"), new Uint8Array([1, 2, 3]));
  return m;
}

const exists = async (uuid: string) => (await readdir(root)).includes(uuid);

describe("delivery outbox", () => {
  test("merge → POST the file with the contract headers → 2xx deletes the recording directory", async () => {
    await stoppedRecording("CALL-1");
    outbox.submit("CALL-1");
    expect(outbox.pending()).toBe(1);
    await outbox.idle();

    expect(merges).toEqual(["CALL-1"]);
    expect(received).toHaveLength(1);
    const r = received[0]!;
    expect(r.method).toBe("POST");
    expect(r.path).toBe("/internal/sfu/recordings/CALL-1");
    expect(r.headers).toMatchObject({
      "x-api-key": KEY,
      "content-type": "audio/ogg;codecs=opus",
      "x-recording-consent-id": "77",
      "x-recording-started-at": "2026-12-14T02:59:00.000Z",
      "x-recording-stopped-at": "2026-12-14T02:59:12.000Z",
      "x-recording-duration-sec": "12",
      "x-recording-sha256": SHA,
    });
    expect(r.headers["x-recording-truncated"]).toBeUndefined();
    expect(Buffer.from(r.body).equals(Buffer.from(AUDIO))).toBe(true);
    expect(new Bun.CryptoHasher("sha256").update(r.body).digest("hex")).toBe(SHA);
    expect(await exists("CALL-1")).toBe(false);
    expect(outbox.pending()).toBe(0);
  });

  test("a truncated recording (max duration, or a leg lost to a disk error) says so", async () => {
    await stoppedRecording("CALL-T", { truncated: true });
    await stoppedRecording("CALL-D", { degraded: true });
    outbox.submit("CALL-T");
    outbox.submit("CALL-D");
    await outbox.idle();
    expect(received.map((r) => r.headers["x-recording-truncated"])).toEqual(["1", "1"]);
  });

  test("5xx and network errors retry with exponential backoff (5 s doubling, capped at 10 min)", async () => {
    await stoppedRecording("CALL-2");
    replies = [503, 500, 502, 500, 500, 500, 500, 500, 500];
    outbox.submit("CALL-2");
    await outbox.idle();
    for (let i = 0; i < 9; i++) await fireTimers();
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 600_000, 600_000]);
    expect(received).toHaveLength(10);
    expect(merges).toEqual(["CALL-2"]); // merged once, delivered many times
    expect(await exists("CALL-2")).toBe(false);
    expect(outbox.pending()).toBe(0);

    // Unreachable backend = network error = retry.
    await stoppedRecording("CALL-3");
    const offline = makeOutbox("http://127.0.0.1:9/");
    delays = [];
    offline.submit("CALL-3");
    await offline.idle();
    expect(delays).toEqual([5_000]);
    expect((await readManifest(root, "CALL-3"))!).toMatchObject({ state: "READY", attempts: 1, firstAttemptAt: now });
  });

  test("gives up 24 h after the first attempt: FAILED, files kept, logged", async () => {
    await stoppedRecording("CALL-4");
    replies = Array(500).fill(500);
    outbox.submit("CALL-4");
    await outbox.idle();
    let rounds = 0;
    while (timers.length > 0 && rounds++ < 500) await fireTimers();
    const m = (await readManifest(root, "CALL-4"))!;
    expect(m.state).toBe("FAILED");
    expect(m.reason).toBe("delivery gave up after 24 h");
    expect(m.notifyFailure).toBe(false);
    expect(now - m.firstAttemptAt!).toBeGreaterThanOrEqual(24 * 3600_000);
    expect(now - m.firstAttemptAt!).toBeLessThan(24 * 3600_000 + 600_000);
    expect(await Bun.file(join(recordingDir(root, "CALL-4"), MERGED_FILE)).exists()).toBe(true);
    expect(logs.some((l) => l.level === "error" && l.message.includes("gave up"))).toBe(true);
    expect(timers).toHaveLength(0);
    expect(outbox.pending()).toBe(0);
  });

  test("every 409 is rejected, even one whose body echoes our checksum: FAILED, reported, files kept, no retry", async () => {
    await stoppedRecording("CALL-5");
    replies = [{ status: 409, body: JSON.stringify({ error: { code: "CONFLICT", details: { stored: "f".repeat(64), received: SHA } } }) }, 204];
    outbox.submit("CALL-5");
    await outbox.idle();
    expect(await exists("CALL-5")).toBe(true);
    expect((await readManifest(root, "CALL-5"))!).toMatchObject({ state: "FAILED", reason: "backend answered 409" });
    expect(await Bun.file(join(recordingDir(root, "CALL-5"), MERGED_FILE)).exists()).toBe(true);
    expect(logs.some((l) => l.level === "error" && l.message.includes("409"))).toBe(true);

    await stoppedRecording("CALL-6");
    received = [];
    replies = [409, 204];
    outbox.submit("CALL-6");
    await outbox.idle();
    expect(received.map((r) => r.path)).toEqual(["/internal/sfu/recordings/CALL-6", "/internal/sfu/recordings/CALL-6/failed"]);
    expect(JSON.parse(new TextDecoder().decode(received[1]!.body))).toEqual({ consentId: 77, result: "FAILED", reason: "backend answered 409" });
    expect(received[1]!.headers).toMatchObject({ "x-api-key": KEY, "content-type": "application/json" });
    const m = (await readManifest(root, "CALL-6"))!;
    expect(m).toMatchObject({ state: "FAILED", notifyFailure: false });
    expect(await Bun.file(join(recordingDir(root, "CALL-6"), MERGED_FILE)).exists()).toBe(true);
    expect(timers).toHaveLength(0);
  });

  test("other 4xx: FAILED without retry", async () => {
    await stoppedRecording("CALL-7");
    replies = [400, 204];
    outbox.submit("CALL-7");
    await outbox.idle();
    expect(received).toHaveLength(2);
    expect(delays).toEqual([]);
    expect((await readManifest(root, "CALL-7"))!.state).toBe("FAILED");
  });

  test("EMPTY → failure webhook with result EMPTY, then the directory goes", async () => {
    await stoppedRecording("CALL-8", { segments: [] });
    mergeResult = async () => ({ result: "EMPTY" });
    outbox.submit("CALL-8");
    await outbox.idle();
    expect(received).toHaveLength(1);
    expect(received[0]!.path).toBe("/internal/sfu/recordings/CALL-8/failed");
    expect(JSON.parse(new TextDecoder().decode(received[0]!.body))).toEqual({ consentId: 77, result: "EMPTY", reason: "no audio was recorded" });
    expect(await exists("CALL-8")).toBe(false);
  });

  test("a failed merge → failure webhook FAILED (retried on 5xx), files kept for manual recovery", async () => {
    await stoppedRecording("CALL-9");
    mergeResult = async () => ({ result: "FAILED", reason: "ffmpeg merge failed (exit 1)" });
    replies = [503, 204];
    outbox.submit("CALL-9");
    await outbox.idle();
    await fireTimers();
    expect(received.map((r) => r.path)).toEqual(["/internal/sfu/recordings/CALL-9/failed", "/internal/sfu/recordings/CALL-9/failed"]);
    expect(JSON.parse(new TextDecoder().decode(received[1]!.body))).toEqual({ consentId: 77, result: "FAILED", reason: "ffmpeg merge failed (exit 1)" });
    expect((await readManifest(root, "CALL-9"))!).toMatchObject({ state: "FAILED", notifyFailure: false, attempts: 3 }); // 1 merge + 2 notices
    expect(await exists("CALL-9")).toBe(true);
    expect(merges).toEqual(["CALL-9"]);
  });

  test("transient merge failures go back to MERGING with the outbox backoff, then deliver", async () => {
    await stoppedRecording("CALL-R");
    let calls = 0;
    const stored = mergeResult;
    mergeResult = async (m) => (++calls <= 2 ? { result: "RETRY", reason: "ffmpeg merge timed out" } : stored(m));
    outbox.submit("CALL-R");
    await outbox.idle();
    expect((await readManifest(root, "CALL-R"))!).toMatchObject({ state: "MERGING", attempts: 1 });
    await fireTimers();
    await fireTimers();
    expect(delays).toEqual([5_000, 10_000]);
    expect(merges).toEqual(["CALL-R", "CALL-R", "CALL-R"]);
    expect(received).toHaveLength(1);
    expect(await exists("CALL-R")).toBe(false);
  });

  test("a merge that keeps failing transiently gives up after 24 h: FAILED, reported, files kept", async () => {
    await stoppedRecording("CALL-G");
    mergeResult = async () => ({ result: "RETRY", reason: "merge I/O error (ENOSPC)" });
    replies = [204];
    outbox.submit("CALL-G");
    await outbox.idle();
    let rounds = 0;
    while (timers.length > 0 && rounds++ < 500) await fireTimers();
    const m = (await readManifest(root, "CALL-G"))!;
    expect(m).toMatchObject({ state: "FAILED", reason: "merge gave up after 24 h", notifyFailure: false });
    expect(received.map((r) => r.path)).toEqual(["/internal/sfu/recordings/CALL-G/failed"]);
    expect(JSON.parse(new TextDecoder().decode(received[0]!.body))).toMatchObject({ result: "FAILED", reason: "merge gave up after 24 h" });
    expect(await exists("CALL-G")).toBe(true);
    expect(merges.length).toBeGreaterThan(100);
  });

  test("without ffmpeg (merge null) MERGING waits on disk while READY recordings are still delivered", async () => {
    await stoppedRecording("NO-FF-MERGING");
    await stoppedRecording("NO-FF-READY", { state: "READY", result: "STORED", durationSec: 12, sha256: SHA, sizeBytes: AUDIO.length });
    await Bun.write(join(recordingDir(root, "NO-FF-READY"), MERGED_FILE), AUDIO);
    const o = createRecordingOutbox({
      root,
      backendUrl: `http://127.0.0.1:${backend.port}`,
      webhookKey: KEY,
      orphanMs: 1000,
      roomStatus: () => "absent",
      merge: null,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    outboxes.push(o);
    await o.resume();
    await o.idle();
    expect(received.map((r) => r.path)).toEqual(["/internal/sfu/recordings/NO-FF-READY"]);
    expect((await readManifest(root, "NO-FF-MERGING"))!.state).toBe("MERGING");
    expect(o.pending()).toBe(0);
  });

  test("resume after a restart: MERGING merges again, READY delivers again, FAILED-and-reported stays put", async () => {
    await stoppedRecording("R-MERGING");
    await stoppedRecording("R-READY", { state: "READY", result: "STORED", durationSec: 12, sha256: SHA, sizeBytes: AUDIO.length, attempts: 3, firstAttemptAt: now - 1000 });
    await Bun.write(join(recordingDir(root, "R-READY"), MERGED_FILE), AUDIO);
    await stoppedRecording("R-DONE-FAILED", { state: "FAILED", reason: "x", notifyFailure: false });
    await Bun.write(join(root, "not-a-recording.txt"), "x");

    const restarted = makeOutbox();
    await restarted.resume();
    await restarted.idle();
    expect(merges).toEqual(["R-MERGING"]);
    expect(received.map((r) => r.path).sort()).toEqual(["/internal/sfu/recordings/R-MERGING", "/internal/sfu/recordings/R-READY"]);
    expect(await exists("R-MERGING")).toBe(false);
    expect(await exists("R-READY")).toBe(false);
    expect(await exists("R-DONE-FAILED")).toBe(true);
  });

  test("resume: a RECORDING left by a crash waits SFU_RECORDING_ORPHAN_MS for a re-arm before it is merged", async () => {
    const startedAt = new Date("2026-12-14T02:50:00Z");
    for (const uuid of ["ORPHAN", "REARMED", "REOPENED"]) {
      await writeManifest(root, {
        ...newManifest(uuid, 77, startedAt),
        segments: [{ role: "AGENT", file: "AGENT-1.ogg", startedAtMs: startedAt.getTime() }],
      });
      await Bun.write(join(recordingDir(root, uuid), "AGENT-1.ogg"), new Uint8Array([1]));
    }
    const statuses: Record<string, RoomStatus> = { ORPHAN: "absent", REARMED: "recording", REOPENED: "open" };
    let nextId = 0;
    const o = createRecordingOutbox({
      root,
      backendUrl: `http://127.0.0.1:${backend.port}`,
      webhookKey: KEY,
      orphanMs: 120_000,
      roomStatus: (uuid) => statuses[uuid]!,
      merge: (m) => {
        merges.push(m.callUuid);
        return mergeResult(m);
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      clock: () => now,
      timers: {
        set: (fn, ms) => {
          const id = ++nextId;
          timers.push({ fn, ms, id });
          delays.push(ms);
          return id;
        },
        clear: (h) => {
          timers = timers.filter((t) => t.id !== h);
        },
      },
    });
    outboxes.push(o);
    await o.resume();
    await o.idle();
    expect(merges).toEqual([]);
    expect(delays).toEqual([120_000, 120_000, 120_000]);
    expect(o.pending()).toBe(3);

    await fireTimers(o);
    // ORPHAN: merged with stoppedAt = last segment write, and delivered.
    expect(merges).toEqual(["ORPHAN"]);
    expect(received.map((r) => r.path)).toEqual(["/internal/sfu/recordings/ORPHAN"]);
    expect(Date.parse(received[0]!.headers["x-recording-stopped-at"]!)).toBeGreaterThan(startedAt.getTime());
    // REARMED: the room records again and owns the directory; nothing scheduled.
    expect((await readManifest(root, "REARMED"))!.state).toBe("RECORDING");
    // REOPENED: the call is live but not re-armed yet: checked again later.
    expect(timers).toHaveLength(1);
    expect(o.pending()).toBe(1);
    statuses.REOPENED = "absent";
    await fireTimers(o);
    expect(merges).toEqual(["ORPHAN", "REOPENED"]);
    expect(o.pending()).toBe(0);
  });

  test("a submit while the job runs runs it once more afterwards; close() cancels scheduled retries", async () => {
    await stoppedRecording("CALL-10");
    replies = [500, 500];
    outbox.submit("CALL-10");
    outbox.submit("CALL-10");
    await outbox.idle();
    expect(received).toHaveLength(2); // the second submit ran right after the first run
    expect(timers).toHaveLength(1); // one retry scheduled, not two
    outbox.close();
    expect(timers).toHaveLength(0);
    outbox.submit("CALL-10"); // ignored after close
    await outbox.idle();
    expect((await readManifest(root, "CALL-10"))!.state).toBe("READY");
  });
});
