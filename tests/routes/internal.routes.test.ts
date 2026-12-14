import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import { makeRecordingController } from "../../src/controllers/recording.controller";
import { makeInternalRoutes } from "../../src/routes/internal.routes";
import { conflict } from "../../src/shared/app-error";
import { makePolicies } from "../../src/policies/policies";
import { setupLogger } from "../../src/shared/logger";
import type { IngestRecordingInput, RecordingUseCases } from "../../src/use-cases/recording.use-cases";
import { makeAuthKit, SFU_WEBHOOK_KEY, T0, TEST_RATE_LIMITS } from "../policies/auth-fakes";
import { listen } from "./test-server";

setupLogger("silent");

const OGG = new TextEncoder().encode("OggS-fake-recording-bytes");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const MAX = 1024;

const ingested: IngestRecordingInput[] = [];
const failed: unknown[] = [];
let created = true;
let failure: Error | null = null;
const useCases = {
  async ingestRecording(input) {
    ingested.push(input);
    if (failure) throw failure;
    return {
      created,
      recording: { callUuid: input.callUuid, storagePath: "recordings/2026/12/CALL-1.ogg.enc", sizeBytes: input.body.byteLength, durationSec: input.durationSec, startedAt: input.startedAt, stoppedAt: input.stoppedAt, retainUntil: T0 },
    };
  },
  async markRecordingFailed(input) {
    failed.push(input);
  },
} satisfies Partial<RecordingUseCases>;

const kit = makeAuthKit();
const servers: Server[] = [];
let base = "";
let disabledBase = "";
let staffToken = "";
let playbackToken = "";

const goodHeaders = (body = OGG): Record<string, string> => ({
  "x-api-key": SFU_WEBHOOK_KEY,
  "content-type": "audio/ogg;codecs=opus",
  "x-recording-consent-id": "42",
  "x-recording-started-at": "2026-12-07T08:00:00.000Z",
  "x-recording-stopped-at": "2026-12-07T08:01:00.000Z",
  "x-recording-duration-sec": "60",
  "x-recording-sha256": sha(body),
});
const upload = (headers: Record<string, string>, body: Uint8Array = OGG, uuid = "CALL-1") =>
  fetch(`${base}/internal/sfu/recordings/${uuid}`, { method: "POST", headers, body: body as BodyInit });
const reportFailure = (headers: Record<string, string>, body: unknown) =>
  fetch(`${base}/internal/sfu/recordings/CALL-1/failed`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

beforeAll(async () => {
  staffToken = (await kit.addStaff("SUPERVISOR")).token;
  playbackToken = (await kit.tokens.issueRecordingToken({ callUuid: "CALL-1", staffId: 1, tokenId: "t" })).token;
  const controller = makeRecordingController(useCases as unknown as RecordingUseCases);
  const mount = (policies: Pick<typeof kit.policies, "requireSfu">) => Router().use("/internal/sfu/recordings", makeInternalRoutes({ controller, policies, maxBytes: MAX }));
  const on = await listen(mount(kit.policies));
  const off = await listen(mount(makePolicies({ authUseCases: kit.authUseCases, rateLimits: TEST_RATE_LIMITS, recording: { enabled: false, webhookKey: SFU_WEBHOOK_KEY } })));
  base = on.base;
  disabledBase = off.base;
  servers.push(on.server, off.server);
});
afterAll(() => servers.forEach((s) => s.close()));

describe("POST /internal/sfu/recordings/:uuid", () => {
  test("201 with { callUuid, storagePath, sizeBytes, durationSec }; the use case gets the parsed headers and exact bytes", async () => {
    created = true;
    const res = await upload(goodHeaders());
    expect(res.status).toBe(201);
    expect(((await res.json()) as { data: unknown }).data).toEqual({ callUuid: "CALL-1", storagePath: "recordings/2026/12/CALL-1.ogg.enc", sizeBytes: OGG.byteLength, durationSec: 60 });
    const input = ingested.at(-1)!;
    expect(input).toMatchObject({ callUuid: "CALL-1", consentId: 42, durationSec: 60, sha256: sha(OGG), mimeType: "audio/ogg;codecs=opus", truncated: false });
    expect(input.startedAt).toEqual(new Date("2026-12-07T08:00:00.000Z"));
    expect(input.stoppedAt).toEqual(new Date("2026-12-07T08:01:00.000Z"));
    expect(new Uint8Array(input.body)).toEqual(OGG);
  });

  test("200 for an idempotent duplicate, and the truncated flag is passed on", async () => {
    created = false;
    try {
      const res = await upload({ ...goodHeaders(), "x-recording-truncated": "1" });
      expect(res.status).toBe(200);
      expect(ingested.at(-1)!.truncated).toBe(true);
    } finally {
      created = true;
    }
  });

  test("a use-case conflict (different checksum, consent mismatch) is 409", async () => {
    failure = conflict("different file");
    try {
      expect((await upload(goodHeaders())).status).toBe(409);
    } finally {
      failure = null;
    }
  });

  test("missing, wrong or non-matching X-Api-Key is 401 and the body is never read by the use case", async () => {
    const before = ingested.length;
    const { "x-api-key": _key, ...noKey } = goodHeaders();
    expect((await upload(noKey)).status).toBe(401);
    expect((await upload({ ...goodHeaders(), "x-api-key": "wrong" })).status).toBe(401);
    expect((await upload({ ...goodHeaders(), "x-api-key": `${SFU_WEBHOOK_KEY}x` })).status).toBe(401);
    expect(ingested.length).toBe(before);
  });

  test("a staff token or a recording token is not the SFU key: 401", async () => {
    const { "x-api-key": _key, ...noKey } = goodHeaders();
    expect((await upload({ ...noKey, authorization: `Bearer ${staffToken}` })).status).toBe(401);
    expect((await upload({ ...noKey, authorization: `Bearer ${playbackToken}` })).status).toBe(401);
    expect((await upload({ ...goodHeaders(), "x-api-key": staffToken })).status).toBe(401);
  });

  test("recording disabled (or no key) refuses even a correct key: 503", async () => {
    const res = await fetch(`${disabledBase}/internal/sfu/recordings/CALL-1`, { method: "POST", headers: goodHeaders(), body: OGG as BodyInit });
    expect(res.status).toBe(503);
    const noKey = makePolicies({ authUseCases: kit.authUseCases, rateLimits: TEST_RATE_LIMITS, recording: { enabled: true, webhookKey: "" } });
    const guarded = await listen(Router().use("/internal/sfu/recordings", makeInternalRoutes({ controller: makeRecordingController(useCases as unknown as RecordingUseCases), policies: noKey, maxBytes: MAX })));
    servers.push(guarded.server);
    expect((await fetch(`${guarded.base}/internal/sfu/recordings/CALL-1`, { method: "POST", headers: { ...goodHeaders(), "x-api-key": "" }, body: OGG as BodyInit })).status).toBe(503);
  });

  test("a body over RECORDING_MAX_BYTES is 413 through the standard error body", async () => {
    const big = new Uint8Array(MAX + 1);
    const before = ingested.length;
    const res = await upload(goodHeaders(big), big);
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(ingested.length).toBe(before);
  });

  test("bad headers or the wrong content type are 400", async () => {
    const before = ingested.length;
    for (const bad of <Record<string, string>[]>[
      { "x-recording-consent-id": "abc" },
      { "x-recording-sha256": "ABC" },
      { "x-recording-duration-sec": "0" },
      { "x-recording-started-at": "yesterday" },
      { "content-type": "audio/ogg" },
      { "content-type": "application/json" },
    ]) {
      const res = await upload({ ...goodHeaders(), ...bad });
      expect(res.status).toBe(400);
    }
    const { "x-recording-sha256": _s, ...noSha } = goodHeaders();
    expect((await upload(noSha)).status).toBe(400);
    expect(ingested.length).toBe(before);
  });

  test("an empty body is 400", async () => {
    expect((await upload(goodHeaders(new Uint8Array()), new Uint8Array())).status).toBe(400);
  });
});

describe("POST /internal/sfu/recordings/:uuid/failed", () => {
  test("204 with no body, and the use case gets { consentId, result, reason }", async () => {
    const res = await reportFailure({ "x-api-key": SFU_WEBHOOK_KEY }, { consentId: 42, result: "EMPTY", reason: "no audio" });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(failed.at(-1)).toEqual({ callUuid: "CALL-1", consentId: 42, result: "EMPTY", reason: "no audio" });
  });

  test("401 without the key, 400 for a bad body", async () => {
    const before = failed.length;
    expect((await reportFailure({}, { consentId: 42, result: "EMPTY", reason: "x" })).status).toBe(401);
    expect((await reportFailure({ "x-api-key": SFU_WEBHOOK_KEY }, { consentId: 42, result: "DONE", reason: "x" })).status).toBe(400);
    expect((await reportFailure({ "x-api-key": SFU_WEBHOOK_KEY }, { consentId: 42, result: "FAILED", reason: "r".repeat(201) })).status).toBe(400);
    expect(failed.length).toBe(before);
  });

  test("503 when recording is disabled", async () => {
    const res = await fetch(`${disabledBase}/internal/sfu/recordings/CALL-1/failed`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": SFU_WEBHOOK_KEY },
      body: JSON.stringify({ consentId: 1, result: "FAILED", reason: "x" }),
    });
    expect(res.status).toBe(503);
  });
});
