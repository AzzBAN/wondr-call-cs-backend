import { describe, expect, test } from "bun:test";
import { CallRecording, type CreateCallRecordingInput } from "../../src/entities/recording/call-recording.entity";
import { InvalidRecordingInput, RecordingAlreadyPurged, RecordingNotExpired, RecordingWithoutConsent } from "../../src/entities/recording/recording.errors";
import { DomainError } from "../../src/entities/domain-error";

const T0 = new Date("2026-12-02T08:00:00Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
const DAY = 24 * 60 * 60 * 1000;

const input = (over: Partial<CreateCallRecordingInput> = {}): CreateCallRecordingInput => ({
  callId: 11,
  consent: { id: 5, decision: "GIVEN" },
  storagePath: "recordings/2026/12/0a1b2c3d-4e5f-6789.ogg.enc",
  checksum: "a".repeat(64),
  mimeType: "audio/ogg;codecs=opus",
  sizeBytes: 48_000,
  durationSec: 60,
  startedAt: T0,
  stoppedAt: at(60),
  retentionDays: 90,
  ...over,
});

describe("CallRecording.create", () => {
  test("builds an unsaved recording with retainUntil = stoppedAt + retentionDays", () => {
    const r = CallRecording.create(input());
    expect(r.snapshot()).toMatchObject({
      callId: 11,
      consentId: 5,
      sizeBytes: 48_000,
      durationSec: 60,
      purgedAt: null,
      createdAt: null,
      retainUntil: new Date(at(60).getTime() + 90 * DAY),
    });
    expect(r.isPurged).toBe(false);
  });

  test("accepts the path RecordingStorage.put() returns: a 26-char call uuid plus -<epoch ms>", () => {
    const storagePath = `recordings/2026/12/01KCDQ4F5ZJ2X7M9P3R8T6V0WY-${T0.getTime()}.ogg.enc`;
    expect(CallRecording.create(input({ storagePath })).snapshot().storagePath).toBe(storagePath);
  });

  test("without a GIVEN consent it is refused (a DomainError, so 409)", () => {
    const err = (() => {
      try {
        CallRecording.create(input({ consent: { id: 5, decision: "DECLINED" } }));
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(RecordingWithoutConsent);
    expect(err).toBeInstanceOf(DomainError);
  });

  test.each([
    ["checksum not hex", { checksum: "z".repeat(64) }],
    ["checksum uppercase", { checksum: "A".repeat(64) }],
    ["checksum too short", { checksum: "a".repeat(63) }],
    ["unsupported mime type", { mimeType: "audio/mpeg" }],
    ["zero size", { sizeBytes: 0 }],
    ["negative size", { sizeBytes: -1 }],
    ["fractional size", { sizeBytes: 10.5 }],
    ["size beyond NUMBER(15)", { sizeBytes: 1e15 }],
    ["stoppedAt equals startedAt", { stoppedAt: T0 }],
    ["stoppedAt before startedAt", { stoppedAt: at(-5) }],
    ["fractional duration", { durationSec: 59.5 }],
    ["zero duration", { durationSec: 0 }],
    ["duration longer than the window + 2s", { durationSec: 63 }],
    ["path outside recordings/", { storagePath: "other/2026/12/abc.ogg.enc" }],
    ["path with traversal", { storagePath: "recordings/2026/12/../abc.ogg.enc" }],
    ["path with a plain .ogg", { storagePath: "recordings/2026/12/abc.ogg" }],
    ["path file name over 26 chars", { storagePath: `recordings/2026/12/${"a".repeat(27)}.ogg.enc` }],
    ["path with a non-numeric suffix after 26 chars", { storagePath: `recordings/2026/12/${"a".repeat(26)}-x1.ogg.enc` }],
    ["retentionDays 0", { retentionDays: 0 }],
    ["retentionDays 3651", { retentionDays: 3651 }],
    ["fractional retentionDays", { retentionDays: 1.5 }],
  ] as const)("rejects %s", (_name, over) => {
    expect(() => CallRecording.create(input(over as Partial<CreateCallRecordingInput>))).toThrow(InvalidRecordingInput);
  });

  test("accepts the boundaries: duration = window + 2s, retention 1 and 3650 days", () => {
    expect(() => CallRecording.create(input({ durationSec: 62 }))).not.toThrow();
    expect(CallRecording.create(input({ retentionDays: 1 })).snapshot().retainUntil).toEqual(new Date(at(60).getTime() + DAY));
    expect(() => CallRecording.create(input({ retentionDays: 3650 }))).not.toThrow();
  });

  test("a fractional window rounds up before the slack", () => {
    // 60.4 s window -> ceil 61, +2 = 63
    expect(() => CallRecording.create(input({ stoppedAt: new Date(T0.getTime() + 60_400), durationSec: 63 }))).not.toThrow();
    expect(() => CallRecording.create(input({ stoppedAt: new Date(T0.getTime() + 60_400), durationSec: 64 }))).toThrow(InvalidRecordingInput);
  });
});

describe("purge", () => {
  const stored = () => CallRecording.restore({ ...CallRecording.create(input({ retentionDays: 1 })).snapshot(), createdAt: T0 });
  const retainUntil = () => stored().snapshot().retainUntil;

  test("before retainUntil it is refused", () => {
    const r = stored();
    expect(() => r.purge(new Date(retainUntil().getTime() - 1))).toThrow(RecordingNotExpired);
    expect(r.isPurged).toBe(false);
  });

  test("at retainUntil it sets purgedAt, then a second purge is refused", () => {
    const r = stored();
    r.purge(retainUntil());
    expect(r.isPurged).toBe(true);
    expect(r.snapshot().purgedAt).toEqual(retainUntil());
    expect(() => r.purge(new Date(retainUntil().getTime() + DAY))).toThrow(RecordingAlreadyPurged);
  });
});
