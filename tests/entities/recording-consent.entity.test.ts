import { describe, expect, test } from "bun:test";
import { RecordingConsent } from "../../src/entities/consent/recording-consent.entity";
import { InvalidConsentInput } from "../../src/entities/consent/consent.errors";

const T0 = new Date("2026-12-02T08:00:00Z");
const HASH = "a".repeat(64);
const valid = { callId: 5, textVersion: "v1.0", textHash: HASH, decision: "GIVEN" as const, verificationStatus: "VERIFIED" as const, nonce: "abc_DEF-123.xyz", now: T0 };

describe("RecordingConsent.record", () => {
  test("keeps the decision with the text hash and the verification status of the moment", () => {
    const consent = RecordingConsent.record({ ...valid, deviceInfo: "  Pixel 8  ", clientIp: "10.0.0.7" });
    expect(consent.snapshot()).toEqual({
      id: null,
      callId: 5,
      textVersion: "v1.0",
      textHash: HASH,
      decision: "GIVEN",
      verificationStatus: "VERIFIED",
      deviceInfo: "Pixel 8",
      clientIp: "10.0.0.7",
      nonce: "abc_DEF-123.xyz",
      createdAt: T0,
    });
  });

  test("a DECLINED decision is valid too; blank device info and ip become null", () => {
    const s = RecordingConsent.record({ ...valid, decision: "DECLINED", deviceInfo: "  ", clientIp: "" }).snapshot();
    expect(s).toMatchObject({ decision: "DECLINED", deviceInfo: null, clientIp: null });
  });

  test("a long user agent is cut to the column size, not refused", () => {
    expect(RecordingConsent.record({ ...valid, deviceInfo: "x".repeat(500) }).snapshot().deviceInfo).toHaveLength(200);
  });

  test("rejects what the columns or the audit trail cannot hold", () => {
    expect(() => RecordingConsent.record({ ...valid, decision: "MAYBE" as never })).toThrow(InvalidConsentInput);
    expect(() => RecordingConsent.record({ ...valid, textVersion: " " })).toThrow(InvalidConsentInput);
    expect(() => RecordingConsent.record({ ...valid, textVersion: "v".repeat(21) })).toThrow(InvalidConsentInput);
    expect(() => RecordingConsent.record({ ...valid, textHash: "ABC" })).toThrow(InvalidConsentInput);
    expect(() => RecordingConsent.record({ ...valid, nonce: "" })).toThrow(InvalidConsentInput);
    expect(() => RecordingConsent.record({ ...valid, nonce: "n".repeat(65) })).toThrow(InvalidConsentInput);
    expect(() => RecordingConsent.record({ ...valid, nonce: "bad nonce;" })).toThrow(InvalidConsentInput);
    expect(() => RecordingConsent.record({ ...valid, clientIp: "1".repeat(46) })).toThrow(InvalidConsentInput);
  });

  test("markSaved sets the id", () => {
    const consent = RecordingConsent.record(valid);
    consent.markSaved(9);
    expect(consent.snapshot().id).toBe(9);
  });
});
