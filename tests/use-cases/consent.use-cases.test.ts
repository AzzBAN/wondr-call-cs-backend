import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { CallSession } from "../../src/entities/call/call-session.entity";
import type { ConsentText } from "../../src/entities/consent/recording-consent.entity";
import { makeEventBus } from "../../src/shared/event-bus";
import { setupLogger } from "../../src/shared/logger";
import type { AppEvent } from "../../src/use-cases/app-events";
import { deriveConsentNonceKey, makeConsentUseCases } from "../../src/use-cases/consent.use-cases";
import { FakeCallSessionRepository } from "../fakes/call-session-repository.fake";
import { FakeRecordingConsentRepository } from "../fakes/recording-consent-repository.fake";
import { makeFakeTransaction } from "../fakes/transaction.fake";

setupLogger("silent");

const T0 = new Date("2026-12-02T08:00:00Z");
const AGENT = 7;
const DEVICE = "dev-2";
const KEY = deriveConsentNonceKey("a-jwt-secret-of-at-least-32-characters");

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const text = (version: string, effectiveFrom: Date, body = `Teks persetujuan ${version}`): ConsentText => ({ version, textBody: body, textHash: sha256(body), effectiveFrom });

function make(nonceKey = KEY, onConsentGiven?: (callUuid: string) => Promise<unknown>) {
  const calls = new FakeCallSessionRepository();
  const consents = new FakeRecordingConsentRepository();
  consents.texts = [text("v1.0", new Date("2026-01-01T00:00:00Z"))];
  const bus = makeEventBus<AppEvent>();
  const published: AppEvent[] = [];
  bus.subscribe((event) => void published.push(event));
  const useCases = makeConsentUseCases({
    callSessionRepository: calls,
    recordingConsentRepository: consents,
    transaction: makeFakeTransaction({ calls, consents }),
    clock: () => T0,
    bus,
    nonceKey,
    onConsentGiven,
  });

  /** A saved guest call. The first one is "CALL-1" on DEVICE with AGENT; others get their own device and agent (one active call each). */
  let seeded = 0;
  async function seedCall(status: "QUEUED" | "ONGOING" | "ENDED" = "ONGOING", uuid = "CALL-1") {
    const n = seeded++;
    const agentId = AGENT + n;
    const call = CallSession.startGuest({ uuid, deviceId: n === 0 ? DEVICE : `${DEVICE}-${n}`, guestName: "Budi", callReason: "GENERAL", now: T0 });
    if (status !== "QUEUED") {
      call.ring(agentId, T0);
      call.answer(agentId, T0);
    }
    if (status === "ENDED") call.endByAgent(agentId, T0);
    await calls.save({} as never, call);
    return uuid;
  }
  const input = (uuid: string, nonce: string, over: Partial<Parameters<typeof useCases.recordConsent>[0]> = {}) => ({
    callUuid: uuid,
    deviceId: DEVICE,
    decision: "GIVEN" as const,
    textVersion: "v1.0",
    nonce,
    deviceInfo: "Pixel 8",
    clientIp: "10.0.0.7",
    ...over,
  });
  const nonceFor = async (uuid: string) => (await useCases.getConsentState({ callUuid: uuid })).prompt!.nonce;
  return { ...useCases, calls, consents, published, seedCall, input, nonceFor };
}

describe("getConsentState", () => {
  test("an ongoing, undecided call gets the newest effective text with its hash and a nonce", async () => {
    const { getConsentState, consents, seedCall } = make();
    consents.texts.push(text("v1.1", new Date("2026-06-01T00:00:00Z"), "Teks baru"), text("v2.0", new Date("2027-01-01T00:00:00Z"), "Belum berlaku"));
    const uuid = await seedCall();
    const state = await getConsentState({ callUuid: uuid });
    expect(state.decision).toBeNull();
    expect(state.prompt).toMatchObject({ textVersion: "v1.1", textBody: "Teks baru", textHash: sha256("Teks baru") });
    expect(state.prompt!.nonce.length).toBeLessThanOrEqual(64);
  });

  test("no prompt unless the call is ONGOING", async () => {
    const { getConsentState, seedCall } = make();
    expect((await getConsentState({ callUuid: await seedCall("QUEUED", "Q") })).prompt).toBeNull();
    expect((await getConsentState({ callUuid: await seedCall("ENDED", "E") })).prompt).toBeNull();
  });

  test("once decided: the decision, no prompt", async () => {
    const { getConsentState, recordConsent, seedCall, input, nonceFor } = make();
    const uuid = await seedCall();
    await recordConsent(input(uuid, await nonceFor(uuid), { decision: "DECLINED" }));
    expect(await getConsentState({ callUuid: uuid })).toEqual({ decision: "DECLINED", prompt: null });
  });

  test("no text in force means no prompt (and no crash); unknown call is a 404", async () => {
    const { getConsentState, consents, seedCall } = make();
    consents.texts = [];
    expect((await getConsentState({ callUuid: await seedCall() })).prompt).toBeNull();
    await expect(getConsentState({ callUuid: "NOPE" })).rejects.toMatchObject({ status: 404 });
  });

  test("every prompt carries a different nonce", async () => {
    const { nonceFor, seedCall } = make();
    const uuid = await seedCall();
    expect(await nonceFor(uuid)).not.toBe(await nonceFor(uuid));
  });
});

describe("recordConsent", () => {
  test("GIVEN stores the decision with the text hash and the call's verification status, plus the event, in one go", async () => {
    const { recordConsent, seedCall, input, nonceFor, consents, calls, published } = make();
    const uuid = await seedCall();
    const nonce = await nonceFor(uuid);

    expect(await recordConsent(input(uuid, nonce))).toEqual({ decision: "GIVEN" });
    expect(consents.rows).toHaveLength(1);
    expect(consents.rows[0]).toMatchObject({
      callId: 1,
      textVersion: "v1.0",
      textHash: sha256("Teks persetujuan v1.0"),
      decision: "GIVEN",
      verificationStatus: "UNVERIFIED",
      deviceInfo: "Pixel 8",
      clientIp: "10.0.0.7",
      nonce,
    });
    expect(calls.events.at(-1)?.event).toMatchObject({ type: "RECORDING_CONSENT_GIVEN", actor: { type: "CALLER" }, detail: "textVersion=v1.0" });
    expect(published.map((e) => e.type === "CALL_CHANGED" && e.cause)).toEqual(["RECORDING_CONSENT_GIVEN"]);
    // Recording is Phase 2: nothing is started.
    expect(calls.eventTypes()).not.toContain("RECORDING_STARTED");
  });

  test("DECLINED is stored, never ends the call, and starts nothing", async () => {
    const { recordConsent, seedCall, input, nonceFor, calls } = make();
    const uuid = await seedCall();
    await recordConsent(input(uuid, await nonceFor(uuid), { decision: "DECLINED" }));
    expect(calls.rows.get(uuid)!.call.status).toBe("ONGOING");
    expect(calls.events.at(-1)?.event.type).toBe("RECORDING_CONSENT_DECLINED");
  });

  test("a second decision is a 409 and changes nothing, whichever nonce it brings", async () => {
    const { recordConsent, seedCall, input, nonceFor, consents, calls } = make();
    const uuid = await seedCall();
    const [first, second] = [await nonceFor(uuid), await nonceFor(uuid)];
    await recordConsent(input(uuid, first));
    const eventCount = calls.events.length;
    await expect(recordConsent(input(uuid, second, { decision: "DECLINED" }))).rejects.toMatchObject({ status: 409 });
    expect(consents.rows).toHaveLength(1);
    expect(consents.rows[0]!.decision).toBe("GIVEN");
    expect(calls.events).toHaveLength(eventCount);
  });

  test("two answers racing: the loser gets a 409 and leaves no event behind", async () => {
    const { recordConsent, seedCall, input, nonceFor, consents, calls } = make();
    const uuid = await seedCall();
    const [nonce, theirs] = [await nonceFor(uuid), await nonceFor(uuid)];
    const eventsBefore = calls.events.length;
    // The other answer commits between our check and our INSERT.
    const check = consents.findDecisionByCall.bind(consents);
    consents.findDecisionByCall = async (t, callId) => {
      const found = await check(t, callId);
      consents.findDecisionByCall = check;
      await recordConsent(input(uuid, theirs));
      return found;
    };
    await expect(recordConsent(input(uuid, nonce, { decision: "DECLINED" }))).rejects.toMatchObject({ status: 409 });
    expect(consents.rows).toHaveLength(1);
    expect(consents.rows[0]!.decision).toBe("GIVEN");
    expect(calls.events.length - eventsBefore).toBe(1);
  });

  test("the nonce is bound to the call and the text version, and forged or damaged ones are refused", async () => {
    const { recordConsent, seedCall, input, nonceFor, consents, calls } = make();
    consents.texts.push(text("v1.1", new Date("2026-06-01T00:00:00Z")));
    const uuid = await seedCall();
    const other = await seedCall("ONGOING", "CALL-2");
    const nonce = await nonceFor(uuid); // issued for v1.1

    const bad = [
      input(other, nonce, { textVersion: "v1.1" }), // another call's nonce
      input(uuid, nonce, { textVersion: "v1.0" }), // another text version
      input(uuid, "x".repeat(10)),
      input(uuid, ""),
      input(uuid, "a".repeat(65)),
      input(uuid, `${nonce.split(".")[0]}.AAAA`), // right random part, wrong mac
      input(uuid, `${nonce}.extra`),
      input(uuid, nonce.slice(0, -2)), // damaged
    ];
    for (const attempt of bad) {
      await expect(recordConsent({ ...attempt, deviceId: DEVICE })).rejects.toMatchObject({ status: 400 });
    }
    expect(consents.rows).toHaveLength(0);
    expect(calls.eventTypes().some((t) => t.startsWith("RECORDING_CONSENT"))).toBe(false);
    expect(await recordConsent(input(uuid, nonce, { textVersion: "v1.1" }))).toEqual({ decision: "GIVEN" });
  });

  test("a nonce signed with another key (e.g. the raw JWT secret) is refused", async () => {
    const jwtSecret = "a-jwt-secret-of-at-least-32-characters";
    const { recordConsent, seedCall, input, consents, calls } = make();
    const uuid = await seedCall();
    const foreign = makeConsentUseCases({
      callSessionRepository: calls,
      recordingConsentRepository: consents,
      transaction: makeFakeTransaction({ calls, consents }),
      clock: () => T0,
      bus: makeEventBus<AppEvent>(),
      nonceKey: jwtSecret, // not derived
    });
    const nonce = (await foreign.getConsentState({ callUuid: uuid })).prompt!.nonce;
    await expect(recordConsent(input(uuid, nonce))).rejects.toMatchObject({ status: 400 });
    expect(deriveConsentNonceKey(jwtSecret)).not.toBe(jwtSecret);
    expect(deriveConsentNonceKey(jwtSecret)).toBe(deriveConsentNonceKey(jwtSecret)); // stable across restarts
  });

  test("only the caller's device may answer: someone else's call looks missing", async () => {
    const { recordConsent, seedCall, input, nonceFor, consents } = make();
    const uuid = await seedCall();
    await expect(recordConsent(input(uuid, await nonceFor(uuid), { deviceId: "dev-9" }))).rejects.toMatchObject({ status: 404 });
    await expect(recordConsent(input("NOPE", await nonceFor(uuid)))).rejects.toMatchObject({ status: 400 }); // the nonce is for another call
    expect(consents.rows).toHaveLength(0);
  });

  test("only during an ongoing call: a nonce issued while it was on cannot be used once it ended", async () => {
    const { recordConsent, seedCall, input, nonceFor, consents, calls } = make();
    const uuid = await seedCall();
    const nonce = await nonceFor(uuid);
    calls.rows.get(uuid)!.call.endByAgent(AGENT, T0);
    await expect(recordConsent(input(uuid, nonce))).rejects.toMatchObject({ status: 409 });
    expect(consents.rows).toHaveLength(0);
  });

  test("an unknown text version, or one not yet in force, is a 400", async () => {
    const { recordConsent, seedCall, input, nonceFor, consents } = make();
    const uuid = await seedCall();
    // The server issues nonces only for texts in force, so get them while the version is, then change the texts.
    consents.texts = [text("v0.1", new Date("2026-01-01T00:00:00Z"))];
    const unknown = await nonceFor(uuid);
    consents.texts = [text("v9.9", new Date("2026-01-01T00:00:00Z"))];
    const future = await nonceFor(uuid);
    consents.texts = [text("v1.0", new Date("2026-01-01T00:00:00Z")), text("v9.9", new Date("2027-01-01T00:00:00Z"))];

    await expect(recordConsent(input(uuid, unknown, { textVersion: "v0.1" }))).rejects.toMatchObject({ status: 400 });
    await expect(recordConsent(input(uuid, future, { textVersion: "v9.9" }))).rejects.toMatchObject({ status: 400 });
    expect(consents.rows).toHaveLength(0);
  });

  test("the stored consent carries the verification status of the moment (a verified guest)", async () => {
    const { recordConsent, seedCall, input, nonceFor, consents, calls } = make();
    const uuid = await seedCall();
    const stored = calls.rows.get(uuid)!.call;
    stored.recordVerificationSuccess(AGENT, 5, T0);
    await recordConsent(input(uuid, await nonceFor(uuid)));
    expect(consents.rows[0]!.verificationStatus).toBe("VERIFIED");
  });

  test("a long user agent is cut, a missing one is stored as null", async () => {
    const { recordConsent, seedCall, input, nonceFor, consents } = make();
    const uuid = await seedCall();
    await recordConsent(input(uuid, await nonceFor(uuid), { deviceInfo: "x".repeat(400), clientIp: null }));
    expect(consents.rows[0]!.deviceInfo).toHaveLength(200);
    expect(consents.rows[0]!.clientIp).toBeNull();
  });
});

describe("onConsentGiven (arming the recording after the commit)", () => {
  test("GIVEN: called once, after both rows and the event were committed and announced", async () => {
    const seen: { uuid: string; consents: number; events: string[]; published: number }[] = [];
    const t = make(KEY, async (uuid) => {
      seen.push({ uuid, consents: t.consents.rows.length, events: t.calls.eventTypes(), published: t.published.length });
    });
    const uuid = await t.seedCall();
    await t.recordConsent(t.input(uuid, await t.nonceFor(uuid)));
    expect(seen).toEqual([{ uuid, consents: 1, events: ["CREATED", "RINGING", "ANSWERED", "RECORDING_CONSENT_GIVEN"], published: 1 }]);
  });

  test("DECLINED never arms", async () => {
    const armed: string[] = [];
    const t = make(KEY, async (uuid) => void armed.push(uuid));
    const uuid = await t.seedCall();
    await t.recordConsent(t.input(uuid, await t.nonceFor(uuid), { decision: "DECLINED" }));
    expect(armed).toEqual([]);
  });

  test("a failed transaction arms nothing", async () => {
    const armed: string[] = [];
    const t = make(KEY, async (uuid) => void armed.push(uuid));
    const uuid = await t.seedCall();
    const nonce = await t.nonceFor(uuid);
    t.calls.conflictOnNextSave = true;
    await expect(t.recordConsent(t.input(uuid, nonce))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(armed).toEqual([]);
  });

  test("the answer does not wait for arming, and a failing hook never fails it", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const t = make(KEY, () => pending);
    const uuid = await t.seedCall();
    expect(await t.recordConsent(t.input(uuid, await t.nonceFor(uuid)))).toEqual({ decision: "GIVEN" });
    release();

    const failing = make(KEY, () => {
      throw new Error("sync boom");
    });
    const other = await failing.seedCall();
    expect(await failing.recordConsent(failing.input(other, await failing.nonceFor(other)))).toEqual({ decision: "GIVEN" });
  });
});
