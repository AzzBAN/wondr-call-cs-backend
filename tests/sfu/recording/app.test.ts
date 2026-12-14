// Recording control API: PUT/DELETE/GET /rooms/:callUuid/recording and /health, on real mediasoup workers.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readManifest } from "../../../sfu/recording/manifest";
import { API_KEY, OPUS_RTP_PARAMETERS, startTestSfu, stopAllTestSfus, type TestSfu } from "../helpers";

afterAll(stopAllTestSfus);

let root = "";
let stopped: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sfu-rec-api-"));
  stopped = [];
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const recordingOpts = () => ({ root, maxDurationMs: 60_000, onStopped: (uuid: string) => void stopped.push(uuid) });

function client(sfu: TestSfu) {
  return async function call(method: string, path: string, body?: unknown, key: string | null = API_KEY) {
    const headers: Record<string, string> = {};
    if (key) headers["X-API-Key"] = key;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(sfu.baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  };
}

async function waitFor(cond: () => boolean, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

describe("recording control API", () => {
  test("needs the API key; validates the call uuid and consentId", async () => {
    const sfu = await startTestSfu({ recording: recordingOpts() });
    const call = client(sfu);
    await call("PUT", "/rooms/c1");
    for (const key of [null, "wrong"]) {
      expect((await call("PUT", "/rooms/c1/recording", { consentId: 1 }, key)).status).toBe(401);
      expect((await call("DELETE", "/rooms/c1/recording", undefined, key)).status).toBe(401);
      expect((await call("GET", "/rooms/c1/recording", undefined, key)).status).toBe(401);
    }
    for (const body of [undefined, {}, { consentId: "1" }, { consentId: 0 }, { consentId: -3 }, { consentId: 1.5 }, { consentId: null }]) {
      const r = await call("PUT", "/rooms/c1/recording", body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 400]);
      expect(r.body.error.code).toBe("VALIDATION_ERROR");
    }
    expect((await call("PUT", "/rooms/bad_id/recording", { consentId: 1 })).status).toBe(400);
    expect((await call("GET", "/rooms/c1/recording")).body).toEqual({ active: false, startedAt: null, legs: [] });
  });

  test("unknown room: 404 for PUT, DELETE and GET", async () => {
    const sfu = await startTestSfu({ recording: recordingOpts() });
    const call = client(sfu);
    expect((await call("PUT", "/rooms/NOPE/recording", { consentId: 1 })).status).toBe(404);
    expect((await call("DELETE", "/rooms/NOPE/recording")).status).toBe(404);
    expect((await call("GET", "/rooms/NOPE/recording")).status).toBe(404);
  });

  test("recording disabled (or no ffmpeg): 503, and /health says so", async () => {
    const sfu = await startTestSfu();
    const call = client(sfu);
    await call("PUT", "/rooms/c1");
    const r = await call("PUT", "/rooms/c1/recording", { consentId: 1 });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("SERVICE_UNAVAILABLE");
    expect((await call("GET", "/health", undefined, null)).body.recording).toEqual({ enabled: false, ffmpeg: false, pendingDeliveries: 0 });

    const withHealth = await startTestSfu({
      recording: recordingOpts(),
      recordingHealth: () => ({ enabled: true, ffmpeg: true, pendingDeliveries: 3 }),
    });
    expect((await client(withHealth)("GET", "/health", undefined, null)).body).toMatchObject({
      status: "ok",
      recording: { enabled: true, ffmpeg: true, pendingDeliveries: 3 },
    });
  });

  test("201 new, 200 again for the same consent, 409 for another; legs for existing and new producers; DELETE 202 hands off", async () => {
    const sfu = await startTestSfu({ recording: recordingOpts() });
    const call = client(sfu);
    await call("PUT", "/rooms/c1");
    const send = (await call("POST", "/rooms/c1/peers/CALLER/transports", { direction: "send" })).body;
    expect((await call("POST", `/rooms/c1/peers/CALLER/transports/${send.id}/produce`, { rtpParameters: OPUS_RTP_PARAMETERS })).status).toBe(201);

    const first = await call("PUT", "/rooms/c1/recording", { consentId: 5 });
    expect(first.status).toBe(201);
    expect(new Date(first.body.startedAt).toISOString()).toBe(first.body.startedAt);
    const again = await call("PUT", "/rooms/c1/recording", { consentId: 5 });
    expect(again).toEqual({ status: 200, body: { startedAt: first.body.startedAt } });
    const other = await call("PUT", "/rooms/c1/recording", { consentId: 6 });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe("CONFLICT");

    // A producer that appears later also gets a leg (no RTP in this test, so no segment).
    const agentSend = (await call("POST", "/rooms/c1/peers/AGENT/transports", { direction: "send" })).body;
    expect((await call("POST", `/rooms/c1/peers/AGENT/transports/${agentSend.id}/produce`, { rtpParameters: OPUS_RTP_PARAMETERS })).status).toBe(201);
    const state = await call("GET", "/rooms/c1/recording");
    expect(state.body).toEqual({
      active: true,
      startedAt: first.body.startedAt,
      legs: [
        { role: "CALLER", packets: 0, bytes: 0, segments: 0 },
        { role: "AGENT", packets: 0, bytes: 0, segments: 0 },
      ],
    });
    expect((await readManifest(root, "c1"))!).toMatchObject({ state: "RECORDING", consentId: 5, startedAt: first.body.startedAt });

    expect((await call("DELETE", "/rooms/c1/recording")).status).toBe(202);
    expect(stopped).toEqual(["c1"]);
    expect((await readManifest(root, "c1"))!).toMatchObject({ state: "MERGING", segments: [] });
    expect((await call("GET", "/rooms/c1/recording")).body).toEqual({ active: false, startedAt: null, legs: [] });
    expect((await call("DELETE", "/rooms/c1/recording")).status).toBe(202); // idempotent
    expect(stopped).toEqual(["c1"]);
    // The stopped recording is still being merged/delivered: arming again is refused.
    expect((await call("PUT", "/rooms/c1/recording", { consentId: 5 })).status).toBe(409);
    // The live call is untouched.
    expect((await call("GET", "/rooms/c1/peers/CALLER")).body.transports).toHaveLength(1);
  });

  test("closing the room, the idle sweep and shutdown all stop the recording and hand it off", async () => {
    let now = 1_000_000;
    const sfu = await startTestSfu({ recording: recordingOpts(), roomIdleMs: 1000, clock: () => now });
    const call = client(sfu);
    for (const id of ["closed", "idle"]) {
      await call("PUT", `/rooms/${id}`);
      expect((await call("PUT", `/rooms/${id}/recording`, { consentId: 9 })).status).toBe(201);
    }

    await call("DELETE", "/rooms/closed");
    await waitFor(() => stopped.includes("closed"));

    now += 2000;
    expect(await sfu.media.sweep()).toEqual(["idle"]);
    await waitFor(() => stopped.includes("idle"));

    await call("PUT", "/rooms/later");
    expect((await call("PUT", "/rooms/later/recording", { consentId: 4 })).status).toBe(201);
    await sfu.media.close();
    expect(stopped).toContain("later");
    for (const id of ["closed", "idle", "later"]) expect((await readManifest(root, id))!.state).toBe("MERGING");
  });
});
