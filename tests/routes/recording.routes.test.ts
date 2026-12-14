import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { makeRecordingController } from "../../src/controllers/recording.controller";
import { makeCallRecordingRoutes, makeRecordingRoutes } from "../../src/routes/recording.routes";
import { parseRange } from "../../src/routes/make-binary-callback";
import { gone } from "../../src/shared/app-error";
import { setupLogger } from "../../src/shared/logger";
import type { CallRecordingSummary, RecordingUseCases } from "../../src/use-cases/recording.use-cases";
import { makeAuthKit, T0 } from "../policies/auth-fakes";
import { listen, send } from "./test-server";

setupLogger("silent");

const AUDIO = Uint8Array.from({ length: 100 }, (_, i) => i);
const SUMMARY: CallRecordingSummary = {
  callId: 1, callUuid: "CALL-1", agentId: 7, agentName: "Rina", callReason: "GENERAL", verificationStatus: "VERIFIED",
  consentTextVersion: "v1.0", mimeType: "audio/ogg;codecs=opus", sizeBytes: 100, durationSec: 60,
  startedAt: T0, stoppedAt: new Date(T0.getTime() + 60_000), retainUntil: new Date(T0.getTime() + 86_400_000), purgedAt: null,
};

const calls: { name: string; input: unknown }[] = [];
let purged = false;
const useCases = {
  async listRecordings(input) {
    calls.push({ name: "listRecordings", input });
    return { items: [SUMMARY], page: input.page, pageSize: input.pageSize, total: 1 };
  },
  async getRecording(input) {
    calls.push({ name: "getRecording", input });
    return {
      recording: SUMMARY,
      call: {} as never,
      consent: { textVersion: "v1.0", textHash: "h".repeat(64), decidedAt: T0 },
      timeline: [{ type: "RECORDING_STARTED", actorType: "SYSTEM", actorId: null, detail: null, occurredAt: T0, offsetSec: 0 }],
    };
  },
  async listRecordingAccess(input) {
    calls.push({ name: "listRecordingAccess", input });
    return { items: [{ staffId: 3, staffName: "Sari", action: "ISSUED", clientIp: "1.2.3.4", userAgent: "UA", occurredAt: T0 }], page: input.page, pageSize: input.pageSize, total: 1 };
  },
  async issuePlaybackUrl(input) {
    calls.push({ name: "issuePlaybackUrl", input });
    if (purged) throw gone("deleted");
    return { url: "/api/recordings/CALL-1/audio?token=abc", expiresAt: T0 };
  },
  async streamRecording(input) {
    calls.push({ name: "streamRecording", input });
    if (purged) throw gone("deleted");
    return { bytes: AUDIO, mimeType: "audio/ogg;codecs=opus" };
  },
} satisfies Partial<RecordingUseCases>;

const kit = makeAuthKit();
let base = "";
let server: Server;
let supervisor = "";
let admin = "";
beforeAll(async () => {
  supervisor = (await kit.addStaff("SUPERVISOR")).token;
  admin = (await kit.addStaff("ADMIN")).token;
  const controller = makeRecordingController({ ...(useCases as unknown as RecordingUseCases) });
  const routes = Router()
    .use("/api/calls", makeCallRecordingRoutes({ controller, policies: kit.policies }))
    .use("/api/recordings", makeRecordingRoutes({ controller, policies: kit.policies }));
  ({ base, server } = await listen(routes));
});
afterAll(() => void server.close());

const playbackToken = async (callUuid = "CALL-1", staffId = 3) => (await kit.tokens.issueRecordingToken({ callUuid, staffId, tokenId: "tok-1" })).token;
const audio = (token: string, range?: string, uuid = "CALL-1") =>
  fetch(`${base}/api/recordings/${uuid}/audio?token=${token}`, { headers: range ? { range } : {} });

describe("QA reads", () => {
  test("list: query is parsed, the DTO has no storage path and carries call reason + verification status", async () => {
    const res = await send(base, "GET", "/api/recordings?agentId=7&includePurged=true&page=2&pageSize=5&from=2026-12-01T00:00:00Z", { token: supervisor });
    expect(res.status).toBe(200);
    const input = calls.at(-1)!.input as Record<string, unknown>;
    expect(input).toMatchObject({ agentId: 7, includePurged: true, page: 2, pageSize: 5, to: null });
    expect(input.from).toEqual(new Date("2026-12-01T00:00:00Z"));
    const item = res.body.data!.items![0]!;
    expect(item).toMatchObject({ callUuid: "CALL-1", agentName: "Rina", callReason: "GENERAL", verificationStatus: "VERIFIED", sizeBytes: 100, durationSec: 60, purgedAt: null });
    expect(item).not.toHaveProperty("storagePath");
    expect(item).not.toHaveProperty("checksum");
  });

  test("list: a bad query is a 400", async () => {
    expect((await send(base, "GET", "/api/recordings?pageSize=1000", { token: supervisor })).status).toBe(400);
    expect((await send(base, "GET", "/api/recordings?from=nope", { token: admin })).status).toBe(400);
  });

  test("metadata: recording, consent proof and timeline (no call, no actor ids)", async () => {
    const res = await send(base, "GET", "/api/calls/CALL-1/recording", { token: admin });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      consent: { textVersion: "v1.0", decidedAt: T0.toISOString() },
      timeline: [{ type: "RECORDING_STARTED", actorType: "SYSTEM", offsetSec: 0, detail: null }],
    });
    expect(res.body.data).not.toHaveProperty("call");
    expect(res.body.data!.timeline).toEqual([expect.not.objectContaining({ actorId: expect.anything() })]);
  });

  test("access log: staff name, ip and user agent, paged", async () => {
    const res = await send(base, "GET", "/api/calls/CALL-1/recording/access?page=1&pageSize=10", { token: supervisor });
    expect(res.body.data!.items![0]).toEqual({ action: "ISSUED", staffId: 3, staffName: "Sari", clientIp: "1.2.3.4", userAgent: "UA", createdAt: T0.toISOString() });
  });
});

describe("recording-url", () => {
  test("SUPERVISOR gets { url, expiresAt } with no-store; the audit gets the user agent", async () => {
    purged = false;
    const res = await send(base, "GET", "/api/calls/CALL-1/recording-url", { token: supervisor, headers: { "user-agent": "QA-Browser/1" } });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ url: "/api/recordings/CALL-1/audio?token=abc", expiresAt: T0.toISOString() });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(calls.at(-1)!.input).toMatchObject({ callUuid: "CALL-1", userAgent: "QA-Browser/1" });
  });

  test("ADMIN is 403 and purged is 410", async () => {
    expect((await send(base, "GET", "/api/calls/CALL-1/recording-url", { token: admin })).status).toBe(403);
    purged = true;
    try {
      const res = await send(base, "GET", "/api/calls/CALL-1/recording-url", { token: supervisor });
      expect(res.status).toBe(410);
      expect(res.body.error?.code).toBe("GONE");
    } finally {
      purged = false;
    }
  });
});

describe("audio", () => {
  test("200 with the whole file and the player headers; the token id reaches the use case", async () => {
    const res = await audio(await playbackToken());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/ogg;codecs=opus");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(AUDIO);
    expect(calls.at(-1)!.input).toMatchObject({ callUuid: "CALL-1", staffId: 3, tokenId: "tok-1" });
  });

  test("Range a-b, a- and -n answer 206 with Content-Range", async () => {
    const token = await playbackToken();
    for (const [range, start, end] of [["bytes=10-19", 10, 19], ["bytes=90-", 90, 99], ["bytes=-5", 95, 99], ["bytes=0-9999", 0, 99]] as const) {
      const res = await audio(token, range);
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe(`bytes ${start}-${end}/100`);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(AUDIO.slice(start, end + 1));
    }
  });

  test("an unsatisfiable range is 416 with Content-Range: bytes */size", async () => {
    const token = await playbackToken();
    for (const range of ["bytes=100-", "bytes=500-600", "bytes=-0", "bytes=20-10"]) {
      const res = await audio(token, range);
      expect(res.status).toBe(416);
      expect(res.headers.get("content-range")).toBe("bytes */100");
    }
  });

  test("parseRange ignores what is not a single byte range", () => {
    expect(parseRange(undefined, 100)).toBe("full");
    expect(parseRange("items=0-5", 100)).toBe("full");
    expect(parseRange("bytes=0-5,10-15", 100)).toBe("full");
    expect(parseRange("bytes=-", 100)).toBe("full");
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
  });

  test("a purged recording is 410 with the JSON error body", async () => {
    purged = true;
    try {
      const res = await audio(await playbackToken());
      expect(res.status).toBe(410);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("GONE");
    } finally {
      purged = false;
    }
  });

  test("no token, a garbage token, a staff token, another call's token and an expired token are all 401", async () => {
    const before = calls.length;
    expect((await fetch(`${base}/api/recordings/CALL-1/audio`)).status).toBe(401);
    expect((await audio("garbage")).status).toBe(401);
    expect((await audio(supervisor)).status).toBe(401);
    expect((await audio(await playbackToken("CALL-2"))).status).toBe(401);
    expect((await fetch(`${base}/api/recordings/CALL-1/audio`, { headers: { authorization: `Bearer ${await playbackToken()}` } })).status).toBe(401);
    const old = await playbackToken();
    kit.clock.now = new Date(T0.getTime() + 301_000);
    try {
      expect((await audio(old)).status).toBe(401);
    } finally {
      kit.clock.now = T0;
    }
    expect(calls.length).toBe(before);
  });
});
