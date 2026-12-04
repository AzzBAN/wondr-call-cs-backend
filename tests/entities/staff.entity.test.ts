import { describe, expect, test } from "bun:test";
import { Staff } from "../../src/entities/staff.entity";
import { InvalidStaffInput } from "../../src/entities/staff.errors";

const T0 = new Date("2026-12-02T08:00:00Z");
const base = { fullName: " Rina Agent ", email: " Rina@BNI.co.id ", passwordHash: "$2b$10$hash", now: T0 };

describe("Staff.register", () => {
  test("an AGENT gets an OFFLINE agent profile; email is trimmed and lowercased", () => {
    const s = Staff.register({ ...base, role: "AGENT", employeeCode: " EMP-01 " }).snapshot();
    expect(s).toMatchObject({ id: null, fullName: "Rina Agent", email: "rina@bni.co.id", role: "AGENT", isActive: true, lastLoginAt: null });
    expect(s.agent).toEqual({ employeeCode: "EMP-01", availability: "OFFLINE", statusChangedAt: T0, createdAt: T0 });
  });

  test("an ADMIN has no agent profile", () => {
    expect(Staff.register({ ...base, role: "ADMIN" }).snapshot().agent).toBeNull();
  });

  test("spec rule #10: AGENT needs an employeeCode, ADMIN must not have one", () => {
    expect(() => Staff.register({ ...base, role: "AGENT" })).toThrow(InvalidStaffInput);
    expect(() => Staff.register({ ...base, role: "AGENT", employeeCode: "  " })).toThrow(InvalidStaffInput);
    expect(() => Staff.register({ ...base, role: "ADMIN", employeeCode: "EMP-01" })).toThrow(InvalidStaffInput);
  });

  test("rejects values the columns cannot hold", () => {
    expect(() => Staff.register({ ...base, role: "ADMIN", fullName: "x".repeat(101) })).toThrow(InvalidStaffInput);
    expect(() => Staff.register({ ...base, role: "ADMIN", email: `${"x".repeat(146)}@b.id` })).toThrow(InvalidStaffInput); // 151 chars
    expect(() => Staff.register({ ...base, role: "ADMIN", email: "not-an-email" })).toThrow(InvalidStaffInput);
    expect(() => Staff.register({ ...base, role: "AGENT", employeeCode: "x".repeat(21) })).toThrow(InvalidStaffInput);
  });

  test("restore round-trips a snapshot without sharing the agent profile", () => {
    const staff = Staff.register({ ...base, role: "AGENT", employeeCode: "EMP-01" });
    staff.markSaved(7);
    const copy = Staff.restore(staff.snapshot());
    expect(copy.snapshot()).toEqual(staff.snapshot());
    expect(copy.snapshot().agent).not.toBe(staff.snapshot().agent);
  });
});
