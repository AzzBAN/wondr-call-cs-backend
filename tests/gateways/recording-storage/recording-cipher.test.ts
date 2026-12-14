import { describe, expect, test } from "bun:test";
import { makeRecordingCipher, parseRecordingKeys } from "../../../src/gateways/recording-storage/recording-cipher";

const b64 = (fill: number) => Buffer.alloc(32, fill).toString("base64");
const KEYS = `k2026a:${b64(1)},k2025b:${b64(2)}`;
const plain = new TextEncoder().encode("OggS fake opus audio bytes");

const cipherFor = (raw: string, active: string) => makeRecordingCipher(parseRecordingKeys(raw, active));
const caught = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as { code?: string; status?: number; message: string };
  }
  return null;
};

describe("recording cipher", () => {
  test("round trip, with the WREC1 header and the key id", () => {
    const cipher = cipherFor(KEYS, "k2026a");
    const sealed = cipher.seal("CALL-1", plain);
    expect(Buffer.from(sealed.subarray(0, 5)).toString()).toBe("WREC1");
    expect(sealed[5]).toBe("k2026a".length);
    expect(Buffer.from(sealed.subarray(6, 12)).toString()).toBe("k2026a");
    expect(sealed.length).toBe(5 + 1 + 6 + 12 + plain.length + 16);
    expect(Buffer.from(cipher.open("CALL-1", sealed))).toEqual(Buffer.from(plain));
  });

  test("same input seals differently each time (random IV)", () => {
    const cipher = cipherFor(KEYS, "k2026a");
    expect(Buffer.from(cipher.seal("C", plain)).equals(Buffer.from(cipher.seal("C", plain)))).toBe(false);
  });

  test("a call's object cannot be opened as another call (AAD)", () => {
    const cipher = cipherFor(KEYS, "k2026a");
    const err = caught(() => cipher.open("CALL-2", cipher.seal("CALL-1", plain)));
    expect(err).toMatchObject({ code: "INTERNAL_ERROR", status: 500 });
  });

  test("a wrong key, a tampered byte, a truncated or foreign object are all refused", () => {
    const cipher = cipherFor(KEYS, "k2026a");
    const sealed = Buffer.from(cipher.seal("C", plain));

    const wrongKey = cipherFor(`k2026a:${b64(9)}`, "k2026a");
    expect(caught(() => wrongKey.open("C", sealed))).toMatchObject({ status: 500 });

    for (const index of [20, sealed.length - 1]) {
      const tampered = Buffer.from(sealed);
      tampered[index] = tampered[index]! ^ 0xff;
      expect(caught(() => cipher.open("C", tampered))).toMatchObject({ status: 500 });
    }
    expect(caught(() => cipher.open("C", sealed.subarray(0, 30)))).toMatchObject({ status: 500 });
    expect(caught(() => cipher.open("C", Buffer.from("not a recording at all, just text")))).toMatchObject({ status: 500 });
    expect(caught(() => cipher.open("C", new Uint8Array()))).toMatchObject({ status: 500 });
  });

  test("rotation: objects sealed with an old key open while a new key is active", () => {
    const sealed = cipherFor(KEYS, "k2025b").seal("C", plain);
    const rotated = cipherFor(KEYS, "k2026a");
    expect(Buffer.from(rotated.open("C", sealed))).toEqual(Buffer.from(plain));
    expect(Buffer.from(rotated.seal("C", plain)).subarray(6, 12).toString()).toBe("k2026a");
    // The old key dropped from the list: those objects are no longer readable.
    expect(caught(() => cipherFor(`k2026a:${b64(1)}`, "k2026a").open("C", sealed))).toMatchObject({ status: 500 });
  });

  test("parseRecordingKeys rejects malformed lists", () => {
    expect(() => parseRecordingKeys("", "a")).toThrow();
    expect(() => parseRecordingKeys(`a:${Buffer.alloc(16).toString("base64")}`, "a")).toThrow(/32 bytes/);
    expect(() => parseRecordingKeys(`a:${b64(1)}`, "b")).toThrow(/active/);
    expect(() => parseRecordingKeys(`a:${b64(1)},a:${b64(2)}`, "a")).toThrow(/duplicate/);
    expect(() => parseRecordingKeys(b64(1), "a")).toThrow();
  });
});
