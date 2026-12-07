import { describe, expect, test } from "bun:test";
import { normalizePhone, samePhone } from "../../src/shared/phone";

describe("normalizePhone", () => {
  test("+62, 62, 0062 and 0 prefixes, with any separators, are the same number", () => {
    const same = ["+6281234567890", "6281234567890", "006281234567890", "081234567890", "0812-3456-7890", "+62 812 3456 7890", "(0812) 3456.7890", "  0812 3456 7890  ", "81234567890", "+62 0812 3456 7890"];
    for (const raw of same) expect(normalizePhone(raw)).toBe("6281234567890");
  });

  test("different numbers stay different", () => {
    expect(normalizePhone("081234567890")).not.toBe(normalizePhone("081234567891"));
    expect(normalizePhone("+6581234567")).toBe("+6581234567"); // Singapore is not Indonesia
    expect(normalizePhone("+6581234567")).not.toBe(normalizePhone("081234567"));
  });

  test("other countries keep their own prefix", () => {
    expect(normalizePhone("0044 20 7946 0958")).toBe("+442079460958");
    expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
  });

  test("nothing usable gives null: empty, no digits, too short, too long, letters in the middle are dropped", () => {
    for (const raw of ["", "   ", "abc", "+-() ", "0", "+62", "62", "0812", "+62812345678901234567"]) expect(normalizePhone(raw)).toBeNull();
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });
});

describe("samePhone", () => {
  test("equal after normalising", () => {
    expect(samePhone("0812-3456-7890", "+6281234567890")).toBe(true);
    expect(samePhone("0812-3456-7890", "+6281234567891")).toBe(false);
  });
  test("an empty or digit-less phone never matches anything, not even another empty one", () => {
    expect(samePhone("", "")).toBe(false);
    expect(samePhone("---", "---")).toBe(false);
    expect(samePhone(null, null)).toBe(false);
    expect(samePhone("", "081234567890")).toBe(false);
    expect(samePhone(null, "081234567890")).toBe(false);
  });
});
