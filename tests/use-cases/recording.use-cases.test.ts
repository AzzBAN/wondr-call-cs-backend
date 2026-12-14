import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { CallSession, CallUuid, type ConsentDecision } from "../../src/entities/call/call-session.entity";
import { RecordingConsent } from "../../src/entities/consent/recording-consent.entity";
import type { RecordingSummary } from "../../src/entities/recording/call-recording.entity";
import type { AppError } from "../../src/shared/app-error";
import { makeEventBus } from "../../src/shared/event-bus";
import { logger, setupLogger } from "../../src/shared/logger";
import { makeTokenService } from "../../src/shared/tokens";
import type { AppEvent } from "../../src/use-cases/app-events";
import { deriveConsentNonceKey, makeConsentUseCases } from "../../src/use-cases/consent.use-cases";
import { makeRecordingUseCases, REARM_AFTER_MS, type IngestRecordingInput } from "../../src/use-cases/recording.use-cases";
import { FakeCallRecordingRepository } from "../fakes/call-recording-repository.fake";
import { FakeCallSessionRepository } from "../fakes/call-session-repository.fake";
import { FakeMediaServer } from "../fakes/media-server.fake";
import { FakeRecordingConsentRepository } from "../fakes/recording-consent-repository.fake";
import { FakeRecordingStorage } from "../fakes/recording-storage.fake";
import { makeFakeTransaction } from "../fakes/transaction.fake";

setupLogger("silent");

const T0 = new Date("2026-12-02T08:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const SECRET = "test-recording-secret-at-least-32-characters";
const AGENT = 7;
const at = (ms: number) => new Date(T0.getTime() + ms);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const AUDIO = new TextEncoder().encode("OggS fake opus audio");

const failure = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e)) as AppError | null;

function make(over: { enabled?: boolean; retentionDays?: number; maxBytes?: number; purgeStorage?: "same" | "none" } = {}) {
  const calls = new FakeCallSessionRepository();
  const consents = new FakeRecordingConsentRepository();
  const recordings = new FakeCallRecordingRepository();
  calls.givenConsents = () => consents.givenConsents();
  const storage = new FakeRecordingStorage();
  const media = new FakeMediaServer();
  const bus = makeEventBus<AppEvent>();
  const published: AppEvent[] = [];
  bus.subscribe((event) => void published.push(event));
  let now = T0;
  const clock = () => now;
  const tokens = makeTokenService({ secret: SECRET, staffTtlSec: 3600, guestTtlSec: 900, callTtlSec: 3600, recordingTtlSec: 300, clock });
  const transaction = makeFakeTransaction({ calls, consents, recordings });
  let tokenSeq = 0;
  const useCases = makeRecordingUseCases({
    callSessionRepository: calls,
    callRecordingRepository: recordings,
    recordingConsentRepository: consents,
    mediaServer: media,
    storage,
    purgeStorage: over.purgeStorage === "none" ? null : storage,
    tokens,
    transaction,
    clock,
    bus,
    enabled: over.enabled ?? true,
    retentionDays: over.retentionDays ?? 365,
    maxBytes: over.maxBytes ?? 1024,
    newTokenId: () => `tok-${++tokenSeq}`,
  });

  let seq = 0;
  /** A saved ONGOING guest call (or ENDED). */
  async function seedCall(status: "ONGOING" | "ENDED" = "ONGOING", uuid = `CALL-${++seq}`) {
    const agentId = AGENT + seq;
    const call = CallSession.startGuest({ uuid, deviceId: `dev-${seq}`, guestName: "Budi", callReason: "GENERAL", now: T0 });
    call.ring(agentId, T0);
    call.answer(agentId, T0);
    if (status === "ENDED") call.endByAgent(agentId, at(1000));
    await calls.save({} as never, call);
    return { uuid, id: call.id!, agentId };
  }
  /** The caller's answer, as consentUseCases stores it (row only). Returns the consent id. */
  async function answer(callId: number, decision: ConsentDecision = "GIVEN", when = now) {
    const consent = RecordingConsent.record({
      callId,
      textVersion: "v1.0",
      textHash: "c".repeat(64),
      decision,
      verificationStatus: "UNVERIFIED",
      nonce: `n-${callId}`,
      now: when,
    });
    await consents.save({} as never, consent);
    return consent.snapshot().id!;
  }
  async function endCall(uuid: string, agentId: number) {
    const call = (await calls.findByUuid({} as never, CallUuid.of(uuid)))!;
    call.endByAgent(agentId, now);
    await calls.save({} as never, call);
  }
  const ingestInput = (uuid: string, consentId: number, over: Partial<IngestRecordingInput> = {}): IngestRecordingInput => ({
    callUuid: uuid,
    consentId,
    body: AUDIO,
    mimeType: "audio/ogg;codecs=opus",
    sha256: sha256(AUDIO),
    startedAt: at(5_000),
    stoppedAt: at(65_000),
    durationSec: 60,
    truncated: false,
    ...over,
  });
  /** A call with GIVEN consent whose recording was stored. */
  async function stored(over: Partial<IngestRecordingInput> = {}) {
    const c = await seedCall();
    const consentId = await answer(c.id);
    await useCases.armRecording({ callUuid: c.uuid });
    await endCall(c.uuid, c.agentId);
    const result = await useCases.ingestRecording(ingestInput(c.uuid, consentId, over));
    return { ...c, consentId, result };
  }
  const startedEvents = (callId: number) => calls.events.filter((e) => e.callId === callId && e.event.type === "RECORDING_STARTED");
  const stoppedEvents = (callId: number) => calls.events.filter((e) => e.callId === callId && e.event.type === "RECORDING_STOPPED");
  const causes = () => published.flatMap((e) => (e.type === "CALL_CHANGED" ? [e.cause] : []));
  return {
    ...useCases,
    calls,
    consents,
    recordings,
    storage,
    media,
    tokens,
    transaction,
    published,
    bus,
    setNow: (d: Date) => void (now = d),
    now: () => now,
    seedCall,
    answer,
    endCall,
    ingestInput,
    stored,
    startedEvents,
    stoppedEvents,
    causes,
  };
}

/** The same fakes behind use cases built with other settings. */
function makeRecordingUseCasesLike(t: ReturnType<typeof make>, over: { enabled: boolean; purgeStorage: FakeRecordingStorage | null }) {
  return makeRecordingUseCases({
    callSessionRepository: t.calls,
    callRecordingRepository: t.recordings,
    recordingConsentRepository: t.consents,
    mediaServer: t.media,
    storage: t.storage,
    purgeStorage: over.purgeStorage,
    tokens: t.tokens,
    transaction: t.transaction,
    clock: t.now,
    bus: t.bus,
    enabled: over.enabled,
    retentionDays: 1,
    maxBytes: 1024,
  });
}

// =============================================================================
// Arming
// =============================================================================

describe("armRecording", () => {
  test("an ONGOING call with GIVEN consent: room opened, SFU armed with that consent, then RECORDING_STARTED announced", async () => {
    const t = make();
    const c = await t.seedCall();
    const consentId = await t.answer(c.id);
    await t.armRecording({ callUuid: c.uuid });
    expect(t.media.calls).toEqual([`open:${c.uuid}`, `start:${c.uuid}:${consentId}`]);
    expect(t.startedEvents(c.id)).toHaveLength(1);
    expect(t.causes()).toEqual(["RECORDING_STARTED"]);
  });

  test("no SFU call while recording is disabled, without consent, after DECLINED, or once the call ended", async () => {
    const disabled = make({ enabled: false });
    const d = await disabled.seedCall();
    await disabled.answer(d.id);
    await disabled.armRecording({ callUuid: d.uuid });
    expect(disabled.media.calls).toEqual([]);

    const t = make();
    const none = await t.seedCall();
    const declined = await t.seedCall();
    await t.answer(declined.id, "DECLINED");
    const ended = await t.seedCall("ENDED");
    await t.answer(ended.id);
    for (const c of [none, declined, ended]) await t.armRecording({ callUuid: c.uuid });
    await t.armRecording({ callUuid: "UNKNOWN-CALL" });
    expect(t.media.calls).toEqual([]);
    expect(t.calls.eventTypes()).not.toContain("RECORDING_STARTED");
  });

  test("the call ends between the SFU arm and the commit: no RECORDING_STARTED, and the SFU is disarmed", async () => {
    const t = make();
    const c = await t.seedCall();
    await t.answer(c.id);
    t.media.onStart = () => t.endCall(c.uuid, c.agentId);
    await t.armRecording({ callUuid: c.uuid });
    expect(t.startedEvents(c.id)).toHaveLength(0);
    expect(t.media.calls.at(-1)).toBe(`stop:${c.uuid}`);
    expect(t.media.rooms.get(c.uuid)).toBeNull();
  });

  test("an SFU 5xx: no RECORDING_STARTED and no error; the sweep arms it again after 10 s", async () => {
    const t = make();
    const c = await t.seedCall();
    await t.answer(c.id);
    t.media.failNext = "start";
    await t.armRecording({ callUuid: c.uuid }); // resolves
    expect(t.startedEvents(c.id)).toHaveLength(0);

    // Not yet: the consent is younger than 10 s.
    expect(await t.rearmStuckRecordings()).toBe(0);
    t.setNow(at(REARM_AFTER_MS));
    expect(await t.rearmStuckRecordings()).toBe(1);
    expect(t.startedEvents(c.id)).toHaveLength(1);
    // Armed now: the sweep leaves it alone.
    t.setNow(at(REARM_AFTER_MS * 3));
    expect(await t.rearmStuckRecordings()).toBe(0);
  });

  test("a failing commit leaves the call for the sweep, which commits RECORDING_STARTED once", async () => {
    const t = make();
    const c = await t.seedCall();
    await t.answer(c.id);
    t.calls.conflictOnNextSave = true;
    await t.armRecording({ callUuid: c.uuid });
    expect(t.startedEvents(c.id)).toHaveLength(0);
    expect(t.media.calls).not.toContain(`stop:${c.uuid}`); // still ONGOING: keep recording
    t.setNow(at(REARM_AFTER_MS));
    expect(await t.rearmStuckRecordings()).toBe(1);
    expect(t.startedEvents(c.id)).toHaveLength(1);
  });

  test("arming twice, one after the other or at once, writes one RECORDING_STARTED", async () => {
    const t = make();
    const c = await t.seedCall();
    await t.answer(c.id);
    await Promise.all([t.armRecording({ callUuid: c.uuid }), t.armRecording({ callUuid: c.uuid })]);
    await t.armRecording({ callUuid: c.uuid });
    expect(t.startedEvents(c.id)).toHaveLength(1);
    expect(t.causes()).toEqual(["RECORDING_STARTED"]);
  });

  test("the SFU lost the room (recreated): armed again with the same consent, no second RECORDING_STARTED", async () => {
    const t = make();
    const c = await t.seedCall();
    const consentId = await t.answer(c.id);
    await t.armRecording({ callUuid: c.uuid });
    t.media.rooms.delete(c.uuid); // SFU restart
    await t.armRecording({ callUuid: c.uuid });
    expect(t.media.rooms.get(c.uuid)).toBe(consentId);
    expect(t.startedEvents(c.id)).toHaveLength(1);
  });

  test("a down SFU stops the re-arm sweep at the first failure (one SFU timeout per tick, not twenty)", async () => {
    const t = make();
    for (let i = 0; i < 3; i++) {
      const c = await t.seedCall();
      await t.answer(c.id);
    }
    t.media.down = true;
    t.setNow(at(REARM_AFTER_MS));
    expect(await t.rearmStuckRecordings()).toBe(1);
    expect(t.media.calls).toHaveLength(1);
    t.media.down = false;
    expect(await t.rearmStuckRecordings()).toBe(3);
    expect(t.calls.eventTypes().filter((e) => e === "RECORDING_STARTED")).toHaveLength(3);
  });

  test("commit fails and the status cannot be read: the call is treated as ongoing (no disarm)", async () => {
    const t = make();
    const c = await t.seedCall();
    await t.answer(c.id);
    t.calls.conflictOnNextSave = true;
    const realRead = t.calls.findSummaryByUuid.bind(t.calls);
    let reads = 0;
    t.calls.findSummaryByUuid = async (uuid) => {
      if (++reads === 2) throw new Error("ORA-03113");
      return realRead(uuid);
    };
    await t.armRecording({ callUuid: c.uuid });
    expect(t.media.calls).not.toContain(`stop:${c.uuid}`);
    expect(t.media.rooms.get(c.uuid)).not.toBeNull();
  });

  test("a call whose recording is already stored is not armed again", async () => {
    const t = make();
    const c = await t.seedCall();
    const consentId = await t.answer(c.id);
    await t.ingestRecording(t.ingestInput(c.uuid, consentId));
    t.recordings.summaries.push({
      callId: c.id, callUuid: c.uuid, agentId: c.agentId, agentName: "A", callReason: "GENERAL", verificationStatus: "LOGGED_IN", consentTextVersion: "v1.0", mimeType: "audio/ogg;codecs=opus",
      sizeBytes: 1, durationSec: 60, startedAt: at(5_000), stoppedAt: at(65_000), retainUntil: at(DAY), purgedAt: null,
    });
    await t.armRecording({ callUuid: c.uuid });
    expect(t.media.calls).toEqual([]);
  });

  test("the sweep is a no-op while disabled", async () => {
    const t = make({ enabled: false });
    const c = await t.seedCall();
    await t.answer(c.id);
    t.setNow(at(REARM_AFTER_MS * 2));
    expect(await t.rearmStuckRecordings()).toBe(0);
    expect(t.media.calls).toEqual([]);
  });
});

describe("consent → arming (wired like use-cases/index.ts)", () => {
  function wire(t: ReturnType<typeof make>) {
    let arming: Promise<void> = Promise.resolve();
    const consentUseCases = makeConsentUseCases({
      callSessionRepository: t.calls,
      recordingConsentRepository: t.consents,
      transaction: t.transaction,
      clock: () => T0,
      bus: t.bus,
      nonceKey: deriveConsentNonceKey(SECRET),
      onConsentGiven: (callUuid) => (arming = t.armRecording({ callUuid })),
    });
    t.consents.texts = [{ version: "v1.0", textBody: "Teks", textHash: "d".repeat(64), effectiveFrom: new Date("2026-01-01T00:00:00Z") }];
    const answerCall = async (uuid: string, deviceId: string, decision: ConsentDecision) => {
      const nonce = (await consentUseCases.getConsentState({ callUuid: uuid })).prompt!.nonce;
      await consentUseCases.recordConsent({ callUuid: uuid, deviceId, decision, textVersion: "v1.0", nonce, deviceInfo: null, clientIp: null });
      await arming;
    };
    return answerCall;
  }

  test("GIVEN: the SFU is asked only after the consent row and RECORDING_CONSENT_GIVEN were committed", async () => {
    const t = make();
    const answerCall = wire(t);
    const c = await t.seedCall();
    const atStart: { consents: number; events: string[] }[] = [];
    t.media.onStart = () => void atStart.push({ consents: t.consents.rows.length, events: t.calls.eventTypes() });
    await answerCall(c.uuid, "dev-1", "GIVEN");
    expect(atStart).toEqual([{ consents: 1, events: ["CREATED", "RINGING", "ANSWERED", "RECORDING_CONSENT_GIVEN"] }]);
    expect(t.causes()).toEqual(["RECORDING_CONSENT_GIVEN", "RECORDING_STARTED"]);
  });

  test("DECLINED: the SFU is never asked", async () => {
    const t = make();
    const answerCall = wire(t);
    const c = await t.seedCall();
    await answerCall(c.uuid, "dev-1", "DECLINED");
    expect(t.media.calls).toEqual([]);
    expect(t.causes()).toEqual(["RECORDING_CONSENT_DECLINED"]);
  });
});

// =============================================================================
// Ingest + failure webhook
// =============================================================================

describe("ingestRecording", () => {
  test("stores the object, then CALL_RECORDING (retainUntil = stoppedAt + configured days) + RECORDING_STOPPED in one go", async () => {
    const t = make({ retentionDays: 30 });
    const { id, uuid, result } = await t.stored();
    expect(result.created).toBe(true);
    expect(result.recording).toMatchObject({ callUuid: uuid, sizeBytes: AUDIO.byteLength, durationSec: 60, retainUntil: new Date(at(65_000).getTime() + 30 * DAY) });
    const row = t.recordings.rows.get(id)!.snapshot();
    expect(row.retainUntil).toEqual(new Date(at(65_000).getTime() + 30 * DAY));
    expect(row.checksum).toBe(sha256(AUDIO));
    expect(t.storage.objects.get(row.storagePath)?.plain).toEqual(AUDIO);
    expect(row.storagePath).toStartWith("recordings/2026/12/");
    const stopped = t.stoppedEvents(id);
    expect(stopped.map((e) => e.event.detail)).toEqual(["result=STORED;durationSec=60"]);
    expect(stopped[0]!.event.detail).not.toContain("recordings/");
    expect(t.causes().at(-1)).toBe("RECORDING_STOPPED");
  });

  test("a truncated recording says so in the event", async () => {
    const t = make();
    const { id } = await t.stored({ truncated: true });
    expect(t.stoppedEvents(id)[0]!.event.detail).toBe("result=STORED;durationSec=60;truncated=1");
  });

  test("unknown call 404; a consent id that is not the call's GIVEN consent 409; nothing is stored", async () => {
    const t = make();
    expect((await failure(t.ingestRecording(t.ingestInput("NO-SUCH-CALL", 1))))?.code).toBe("NOT_FOUND");

    const c = await t.seedCall();
    const consentId = await t.answer(c.id);
    expect((await failure(t.ingestRecording(t.ingestInput(c.uuid, consentId + 99))))?.code).toBe("CONFLICT");

    const declined = await t.seedCall();
    const declinedId = await t.answer(declined.id, "DECLINED");
    expect((await failure(t.ingestRecording(t.ingestInput(declined.uuid, declinedId))))?.code).toBe("CONFLICT");

    expect(t.storage.calls).toEqual([]);
    expect(t.recordings.rows.size).toBe(0);
  });

  test("a body that does not match its checksum is a 400; one over RECORDING_MAX_BYTES a 413; nothing is stored", async () => {
    const t = make({ maxBytes: AUDIO.byteLength });
    const c = await t.seedCall();
    const consentId = await t.answer(c.id);
    expect((await failure(t.ingestRecording(t.ingestInput(c.uuid, consentId, { sha256: "0".repeat(64) }))))?.status).toBe(400);
    const big = new Uint8Array(AUDIO.byteLength + 1);
    expect((await failure(t.ingestRecording(t.ingestInput(c.uuid, consentId, { body: big, sha256: sha256(big) }))))?.status).toBe(413);
    expect(t.storage.calls).toEqual([]);
  });

  test("the same file again (an SFU retry) returns the stored one with created=false; a different one is a 409", async () => {
    const t = make();
    const { uuid, consentId, result } = await t.stored();
    const putsBefore = t.storage.calls.filter((c) => c === "put").length;

    const again = await t.ingestRecording(t.ingestInput(uuid, consentId));
    expect(again).toEqual({ recording: result.recording, created: false });

    const other = new TextEncoder().encode("another file");
    expect((await failure(t.ingestRecording(t.ingestInput(uuid, consentId, { body: other, sha256: sha256(other) }))))?.code).toBe("CONFLICT");
    expect(t.storage.calls.filter((c) => c === "put").length).toBe(putsBefore);
    expect(t.recordings.rows.size).toBe(1);
  });

  test("a failing transaction deletes the object it just stored and rethrows (the SFU retries)", async () => {
    const t = make();
    const c = await t.seedCall();
    const consentId = await t.answer(c.id);
    const realSave = t.calls.save.bind(t.calls);
    let failOnce = true;
    t.calls.save = async (tx, call) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("ORA-03113: end-of-file on communication channel");
      }
      return realSave(tx, call);
    };
    expect((await failure(t.ingestRecording(t.ingestInput(c.uuid, consentId))))?.message).toContain("ORA-03113");
    expect(t.storage.calls).toEqual(["put", "delete"]);
    expect(t.storage.objects.size).toBe(0);
    expect(t.recordings.rows.size).toBe(0);
    expect(t.stoppedEvents(c.id)).toHaveLength(0);

    // The retry succeeds.
    expect((await t.ingestRecording(t.ingestInput(c.uuid, consentId))).created).toBe(true);
  });

  test("the call changed meanwhile (status conflict): reloaded and saved on the second try, never a 409", async () => {
    const t = make();
    const c = await t.seedCall();
    const consentId = await t.answer(c.id);
    t.calls.conflictOnNextSave = true;
    const result = await t.ingestRecording(t.ingestInput(c.uuid, consentId));
    expect(result.created).toBe(true);
    expect(t.recordings.rows.size).toBe(1);
    expect(t.stoppedEvents(c.id)).toHaveLength(1);
    expect(t.storage.calls).toEqual(["put"]);
  });

  test("a call that keeps changing: 503 (the SFU retries), the object is removed, nothing is saved", async () => {
    const t = make();
    const c = await t.seedCall();
    const consentId = await t.answer(c.id);
    t.calls.save = async () => {
      throw (await import("../../src/shared/app-error")).conflict("changed");
    };
    const err = await failure(t.ingestRecording(t.ingestInput(c.uuid, consentId)));
    expect(err?.status).toBe(503);
    expect(t.storage.calls).toEqual(["put", "delete"]);
    expect(t.recordings.rows.size).toBe(0);
  });

  test("two deliveries racing: the loser keeps the winner's object (same path) and answers created=false", async () => {
    const t = make();
    const c = await t.seedCall();
    const consentId = await t.answer(c.id);
    const realSave = t.recordings.save.bind(t.recordings);
    let raced = false;
    t.recordings.save = async (tx, recording) => {
      if (!raced) {
        raced = true;
        await t.transaction((other) => realSave(other, recording)); // the other delivery commits first
      }
      return realSave(tx, recording); // ours now hits pk_call_recording
    };
    const result = await t.ingestRecording(t.ingestInput(c.uuid, consentId));
    expect(result.created).toBe(false);
    expect(t.storage.calls).not.toContain("delete");
    expect(t.storage.objects.size).toBe(1);
  });
});

describe("markRecordingFailed", () => {
  test("writes RECORDING_STOPPED with the result and a cleaned reason (never a path), once", async () => {
    const t = make();
    const c = await t.seedCall();
    const consentId = await t.answer(c.id);
    await t.armRecording({ callUuid: c.uuid });
    const input = { callUuid: c.uuid, consentId, result: "FAILED" as const, reason: "ffmpeg exited 1 at /var/lib/sfu/rec/x.ogg" };
    await t.markRecordingFailed(input);
    await t.markRecordingFailed(input); // SFU retry
    const details = t.stoppedEvents(c.id).map((e) => e.event.detail);
    expect(details).toHaveLength(1);
    expect(details[0]).toStartWith("result=FAILED;reason=ffmpeg exited 1 at");
    expect(details[0]).not.toContain("/");
    expect(t.causes().at(-1)).toBe("RECORDING_STOPPED");
  });

  test("EMPTY for a call that never got RECORDING_STARTED is still recorded", async () => {
    const t = make();
    const c = await t.seedCall("ENDED");
    const consentId = await t.answer(c.id);
    await t.markRecordingFailed({ callUuid: c.uuid, consentId, result: "EMPTY", reason: "no audio" });
    expect(t.stoppedEvents(c.id).map((e) => e.event.detail)).toEqual(["result=EMPTY;reason=no audio"]);
  });

  test("wrong consent 409, unknown call 404, and a stored recording makes a late failure report a no-op", async () => {
    const t = make();
    expect((await failure(t.markRecordingFailed({ callUuid: "NOPE", consentId: 1, result: "FAILED", reason: "x" })))?.code).toBe("NOT_FOUND");
    const { id, uuid, consentId } = await t.stored();
    expect((await failure(t.markRecordingFailed({ callUuid: uuid, consentId: consentId + 1, result: "FAILED", reason: "x" })))?.code).toBe("CONFLICT");
    await t.markRecordingFailed({ callUuid: uuid, consentId, result: "FAILED", reason: "late" });
    expect(t.stoppedEvents(id).map((e) => e.event.detail)).toEqual(["result=STORED;durationSec=60"]);
  });
});

// =============================================================================
// QA reads + playback
// =============================================================================

function summaryOf(t: ReturnType<typeof make>, s: { id: number; uuid: string; agentId: number }, over: Partial<RecordingSummary> = {}): RecordingSummary {
  const row = t.recordings.rows.get(s.id)!.snapshot();
  return {
    callId: s.id,
    callUuid: s.uuid,
    agentId: s.agentId,
    agentName: "Agent",
    callReason: "GENERAL",
    verificationStatus: "LOGGED_IN",
    consentTextVersion: "v1.0",
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    durationSec: row.durationSec,
    startedAt: row.startedAt,
    stoppedAt: row.stoppedAt,
    retainUntil: row.retainUntil,
    purgedAt: row.purgedAt,
    ...over,
  };
}

describe("getRecording / listRecordings / listRecordingAccess", () => {
  test("metadata, the consent proof and the call's events with offsets from the recording start", async () => {
    const t = make();
    const s = await t.stored();
    t.recordings.summaries.push(summaryOf(t, s));
    const detail = await t.getRecording({ callUuid: s.uuid });
    expect(detail.recording.callUuid).toBe(s.uuid);
    expect(detail.call.uuid).toBe(s.uuid);
    expect(detail.consent).toEqual({ textVersion: "v1.0", textHash: "c".repeat(64), decidedAt: T0 });
    // Recording started at T0+5s: events at T0 are 5 s before it.
    expect(detail.timeline.find((e) => e.type === "ANSWERED")?.offsetSec).toBe(-5);
    expect(detail.timeline.map((e) => e.type)).toContain("RECORDING_STOPPED");
    expect(JSON.stringify(detail)).not.toContain("recordings/");
  });

  test("404 when the call has no recording; lists pass through with includePurged", async () => {
    const t = make();
    expect((await failure(t.getRecording({ callUuid: "CALL-X" })))?.code).toBe("NOT_FOUND");
    const s = await t.stored();
    t.recordings.summaries.push(summaryOf(t, s, { purgedAt: T0 }));
    const page = { from: null, to: null, agentId: null, page: 1, pageSize: 10 };
    expect((await t.listRecordings({ ...page, includePurged: false })).total).toBe(0);
    expect((await t.listRecordings({ ...page, includePurged: true })).total).toBe(1);
    t.recordings.accessViews.push({ staffId: 3, staffName: "Sup", action: "ISSUED", clientIp: null, userAgent: null, occurredAt: T0 });
    expect((await t.listRecordingAccess({ callUuid: s.uuid, page: 1, pageSize: 10 })).items).toHaveLength(1);
  });
});

describe("issuePlaybackUrl / streamRecording", () => {
  const who = { staffId: 3, clientIp: "10.0.0.9", userAgent: "Chrome" };

  test("ISSUED is written, then a 5-minute token bound to the call and the staff member is returned", async () => {
    const t = make();
    const s = await t.stored();
    t.recordings.summaries.push(summaryOf(t, s));
    const { url, expiresAt } = await t.issuePlaybackUrl({ callUuid: s.uuid, ...who });
    expect(t.recordings.accesses).toEqual([{ callId: s.id, staffId: 3, action: "ISSUED", tokenId: "tok-1", clientIp: "10.0.0.9", userAgent: "Chrome", at: T0 }]);
    expect(url).toStartWith(`/api/recordings/${s.uuid}/audio?token=`);
    expect(expiresAt).toEqual(at(300_000));
    const token = decodeURIComponent(new URL(url, "http://x").searchParams.get("token")!);
    expect(await t.tokens.verifyRecordingToken(token)).toMatchObject({ callUuid: s.uuid, staffId: 3, tokenId: "tok-1" });

    // Expired after 5 minutes: the policy (verifyRecordingToken) refuses it.
    t.setNow(at(301_000));
    expect(await t.tokens.verifyRecordingToken(token)).toBeNull();
  });

  test("streaming returns the plain bytes and logs STREAMED once per token, however many Range requests", async () => {
    const t = make();
    const s = await t.stored();
    t.recordings.summaries.push(summaryOf(t, s));
    const first = await t.streamRecording({ callUuid: s.uuid, tokenId: "tok-a", ...who });
    await t.streamRecording({ callUuid: s.uuid, tokenId: "tok-a", ...who });
    await t.streamRecording({ callUuid: s.uuid, tokenId: "tok-b", ...who });
    expect(first).toEqual({ bytes: AUDIO, mimeType: "audio/ogg;codecs=opus" });
    expect(t.recordings.accesses.map((a) => `${a.action}:${a.tokenId}`)).toEqual(["STREAMED:tok-a", "STREAMED:tok-b"]);
  });

  test("a stored object that fails its checksum: 500, logged without the bytes", async () => {
    const t = make();
    const s = await t.stored();
    t.recordings.summaries.push(summaryOf(t, s));
    const path = t.recordings.rows.get(s.id)!.snapshot().storagePath;
    t.storage.objects.set(path, { callUuid: s.uuid, plain: new TextEncoder().encode("tampered") });
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const err = await failure(t.streamRecording({ callUuid: s.uuid, tokenId: "tok-a", ...who }));
      expect(err?.status).toBe(500);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(String(errors.mock.calls[0]![0])).toContain(s.uuid);
      expect(String(errors.mock.calls[0]![0])).not.toContain("recordings/");
    } finally {
      errors.mockRestore();
    }
  });

  test("a purged recording is a 410 for both, without touching storage or writing access rows", async () => {
    const t = make({ retentionDays: 1 });
    const s = await t.stored();
    t.setNow(at(65_000 + DAY));
    expect(await t.purgeExpiredRecordings({ limit: 10 })).toBe(1);
    t.recordings.summaries.push(summaryOf(t, s));
    const callsBefore = [...t.storage.calls];
    expect((await failure(t.issuePlaybackUrl({ callUuid: s.uuid, ...who })))?.status).toBe(410);
    expect((await failure(t.streamRecording({ callUuid: s.uuid, tokenId: "tok-a", ...who })))?.status).toBe(410);
    // The summary may lag (read side): the entity check inside the transaction still says 410.
    t.recordings.summaries[0] = { ...t.recordings.summaries[0]!, purgedAt: null };
    expect((await failure(t.streamRecording({ callUuid: s.uuid, tokenId: "tok-b", ...who })))?.status).toBe(410);
    expect(t.storage.calls).toEqual(callsBefore);
    expect(t.recordings.accesses).toEqual([]);
  });

  test("recording disabled: playback is a 503 before any ISSUED or STREAMED row", async () => {
    const t = make();
    const s = await t.stored();
    t.recordings.summaries.push(summaryOf(t, s));
    const off = makeRecordingUseCasesLike(t, { enabled: false, purgeStorage: null });
    expect((await failure(off.issuePlaybackUrl({ callUuid: s.uuid, ...who })))?.status).toBe(503);
    expect((await failure(off.streamRecording({ callUuid: s.uuid, tokenId: "tok-a", ...who })))?.status).toBe(503);
    expect(t.recordings.accesses).toEqual([]);
  });

  test("404 when there is no recording", async () => {
    const t = make();
    expect((await failure(t.issuePlaybackUrl({ callUuid: "CALL-X", ...who })))?.code).toBe("NOT_FOUND");
    expect((await failure(t.streamRecording({ callUuid: "CALL-X", tokenId: "t", ...who })))?.code).toBe("NOT_FOUND");
  });
});

// =============================================================================
// Retention (R2)
// =============================================================================

describe("purgeExpiredRecordings", () => {
  let restore: (() => void) | null = null;
  afterEach(() => {
    restore?.();
    restore = null;
  });

  test("nothing before retainUntil; at retainUntil the object is deleted, then the row marked purged", async () => {
    const t = make({ retentionDays: 2 });
    const s = await t.stored();
    const row = () => t.recordings.rows.get(s.id)!.snapshot();
    const retainUntil = new Date(at(65_000).getTime() + 2 * DAY);
    expect(row().retainUntil).toEqual(retainUntil);

    t.setNow(new Date(retainUntil.getTime() - 1));
    expect(await t.purgeExpiredRecordings({ limit: 20 })).toBe(0);
    expect(t.storage.calls).not.toContain("delete");

    t.setNow(retainUntil);
    expect(await t.purgeExpiredRecordings({ limit: 20 })).toBe(1);
    expect(t.storage.objects.size).toBe(0);
    expect(row().purgedAt).toEqual(retainUntil);

    // Already purged: skipped.
    expect(await t.purgeExpiredRecordings({ limit: 20 })).toBe(0);
    expect(t.storage.calls.filter((c) => c === "delete")).toHaveLength(1);
  });

  test("a storage delete failure leaves the row unmarked; the next tick retries", async () => {
    const t = make({ retentionDays: 1 });
    const s = await t.stored();
    t.setNow(at(65_000 + DAY));
    t.storage.failNext = "delete";
    expect(await t.purgeExpiredRecordings({ limit: 20 })).toBe(0);
    expect(t.recordings.rows.get(s.id)!.isPurged).toBe(false);
    expect(t.storage.objects.size).toBe(1);
    expect(await t.purgeExpiredRecordings({ limit: 20 })).toBe(1);
    expect(t.recordings.rows.get(s.id)!.isPurged).toBe(true);
  });

  test("a failed mark: the next tick deletes again (a no-op) and marks it", async () => {
    const t = make({ retentionDays: 1 });
    const s = await t.stored();
    t.setNow(at(65_000 + DAY));
    const realSave = t.recordings.save.bind(t.recordings);
    let failOnce = true;
    t.recordings.save = async (tx, recording) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("ORA-03113: end-of-file on communication channel");
      }
      return realSave(tx, recording);
    };
    restore = () => void (t.recordings.save = realSave);
    expect(await t.purgeExpiredRecordings({ limit: 20 })).toBe(0);
    expect(t.storage.objects.size).toBe(0);
    expect(t.recordings.rows.get(s.id)!.isPurged).toBe(false);

    expect(await t.purgeExpiredRecordings({ limit: 20 })).toBe(1);
    expect(t.storage.calls.filter((c) => c === "delete")).toHaveLength(2);
    expect(t.recordings.rows.get(s.id)!.isPurged).toBe(true);
  });

  test("at most `limit` per tick", async () => {
    const t = make({ retentionDays: 1 });
    await t.stored();
    await t.stored();
    t.setNow(at(65_000 + DAY));
    expect(await t.purgeExpiredRecordings({ limit: 1 })).toBe(1);
    expect(await t.purgeExpiredRecordings({ limit: 1 })).toBe(1);
    expect(await t.purgeExpiredRecordings({ limit: 1 })).toBe(0);

  });

  test("a storage failure stops the tick: one delete attempt, the rest wait for the next tick", async () => {
    const t = make({ retentionDays: 1 });
    await t.stored();
    await t.stored();
    t.setNow(at(65_000 + DAY));
    t.storage.failNext = "delete";
    expect(await t.purgeExpiredRecordings({ limit: 20 })).toBe(0);
    expect(t.storage.calls.filter((c) => c === "delete")).toHaveLength(1);
    expect(await t.purgeExpiredRecordings({ limit: 20 })).toBe(2);
  });

  test("retention keeps running while recording is disabled (purge-only storage); without S3 it warns and waits", async () => {
    const t = make({ retentionDays: 1 });
    const s = await t.stored();
    t.setNow(at(65_000 + DAY));
    // Same data, now with recording switched off: the purge-only storage still deletes.
    const off = makeRecordingUseCasesLike(t, { enabled: false, purgeStorage: t.storage });
    const infos = spyOn(logger, "info").mockImplementation(() => {});
    try {
      expect(await off.purgeExpiredRecordings({ limit: 20 })).toBe(1);
      expect(String(infos.mock.calls[0]![0])).toContain(s.uuid); // the log names call uuids
    } finally {
      infos.mockRestore();
    }

    const u = make({ retentionDays: 1 });
    await u.stored();
    u.setNow(at(65_000 + DAY));
    const noS3 = makeRecordingUseCasesLike(u, { enabled: false, purgeStorage: null });
    const warns = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      expect(await noS3.purgeExpiredRecordings({ limit: 20 })).toBe(0);
      expect(warns).toHaveBeenCalledTimes(1);
      expect(u.storage.calls).not.toContain("delete");
    } finally {
      warns.mockRestore();
    }
  });
});
