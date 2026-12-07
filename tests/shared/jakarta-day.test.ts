import { describe, expect, test } from "bun:test";
import { isCalendarDay, jakartaDayOf, jakartaDayRange } from "../../src/shared/jakarta-day";

// Decision 8: "today" is the Asia/Jakarta calendar day (UTC+7, no DST).

describe("jakartaDayOf", () => {
  test("17:00 UTC is already the next day in Jakarta", () => {
    expect(jakartaDayOf(new Date("2026-12-06T16:59:59.999Z"))).toBe("2026-12-06");
    expect(jakartaDayOf(new Date("2026-12-06T17:00:00.000Z"))).toBe("2026-12-07");
  });

  test("crosses month and year boundaries", () => {
    expect(jakartaDayOf(new Date("2026-12-31T17:00:00Z"))).toBe("2027-01-01");
    expect(jakartaDayOf(new Date("2028-02-28T18:00:00Z"))).toBe("2028-02-29");
    expect(jakartaDayOf(new Date("2027-02-28T18:00:00Z"))).toBe("2027-03-01");
  });
});

describe("jakartaDayRange", () => {
  test("a day is [00:00, next 00:00) Jakarta, expressed in UTC", () => {
    const { from, to } = jakartaDayRange("2026-12-07");
    expect(from.toISOString()).toBe("2026-12-06T17:00:00.000Z");
    expect(to.toISOString()).toBe("2026-12-07T17:00:00.000Z");
  });

  test("the range of the day of an instant contains that instant, and nothing before from or from to", () => {
    for (const iso of ["2026-12-06T16:59:59.999Z", "2026-12-06T17:00:00.000Z", "2026-12-07T04:00:00Z", "2026-12-07T16:59:59.999Z", "2027-01-01T00:00:00Z"]) {
      const at = new Date(iso);
      const { from, to } = jakartaDayRange(jakartaDayOf(at));
      expect(at.getTime()).toBeGreaterThanOrEqual(from.getTime());
      expect(at.getTime()).toBeLessThan(to.getTime());
      expect(to.getTime() - from.getTime()).toBe(86_400_000);
    }
  });

  test("leap day", () => {
    expect(jakartaDayRange("2028-02-29").to.toISOString()).toBe("2028-02-29T17:00:00.000Z");
  });
});

describe("isCalendarDay", () => {
  test("accepts real dates only", () => {
    expect(isCalendarDay("2026-12-07")).toBe(true);
    expect(isCalendarDay("2028-02-29")).toBe(true);
    expect(isCalendarDay("2027-02-29")).toBe(false);
    expect(isCalendarDay("2026-13-01")).toBe(false);
    expect(isCalendarDay("2026-12-7")).toBe(false);
    expect(isCalendarDay("2026-12-07T00:00:00Z")).toBe(false);
    expect(isCalendarDay("")).toBe(false);
  });
});
