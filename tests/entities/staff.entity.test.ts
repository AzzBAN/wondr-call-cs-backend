import { describe, expect, test } from "bun:test";
import { Staff } from "../../src/entities/staff/staff.entity";
import { InvalidStaffInput, InvalidStaffState, NotAnAgent } from "../../src/entities/staff/staff.errors";

const T0 = new Date("2026-12-02T08:00:00Z");
const T1 = new Date("2026-12-02T08:05:00Z");
const T2 = new Date("2026-12-02T08:10:00Z");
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

describe("Staff availability & call assignment", () => {
  test("AGENT transitions between OFFLINE, AVAILABLE, and AWAY and updates statusChangedAt", () => {
    const agent = Staff.register({ ...base, role: "AGENT", employeeCode: "EMP-01" });
    agent.setAvailability("AVAILABLE", T1);
    expect(agent.snapshot().agent).toMatchObject({ availability: "AVAILABLE", statusChangedAt: T1 });

    agent.setAvailability("AVAILABLE", T2); // no-op when unchanged
    expect(agent.snapshot().agent?.statusChangedAt).toBe(T1);

    agent.setAvailability("AWAY", T2);
    expect(agent.snapshot().agent).toMatchObject({ availability: "AWAY", statusChangedAt: T2 });
  });

  test("ADMIN has no availability (NotAnAgent)", () => {
    const admin = Staff.register({ ...base, role: "ADMIN" });
    expect(() => admin.setAvailability("AVAILABLE", T1)).toThrow(NotAnAgent);
    expect(() => admin.claimForCall(T1)).toThrow(NotAnAgent);
    expect(() => admin.releaseFromCall(T1)).toThrow(NotAnAgent);
  });

  test("claimForCall requires active AVAILABLE agent; BUSY blocks manual availability changes", () => {
    const agent = Staff.register({ ...base, role: "AGENT", employeeCode: "EMP-01" });
    expect(() => agent.claimForCall(T1)).toThrow(InvalidStaffState);

    agent.setAvailability("AVAILABLE", T1);
    agent.claimForCall(T2);
    expect(agent.snapshot().agent).toMatchObject({ availability: "BUSY", statusChangedAt: T2 });
    expect(() => agent.setAvailability("AWAY", T2)).toThrow(InvalidStaffState);
    expect(() => agent.setAvailability("OFFLINE", T2)).toThrow(InvalidStaffState);
  });

  test("releaseFromCall returns active agent to AVAILABLE and deactivated agent to OFFLINE", () => {
    const agent = Staff.register({ ...base, role: "AGENT", employeeCode: "EMP-01" });
    agent.setAvailability("AVAILABLE", T0);
    agent.claimForCall(T1);
    agent.releaseFromCall(T2);
    expect(agent.snapshot().agent).toMatchObject({ availability: "AVAILABLE", statusChangedAt: T2 });

    // Deactivated mid-call: stays BUSY during call, drops OFFLINE once released
    agent.claimForCall(T1);
    agent.deactivate(T1);
    expect(agent.snapshot().isActive).toBe(false);
    expect(agent.snapshot().agent?.availability).toBe("BUSY");
    agent.releaseFromCall(T2);
    expect(agent.snapshot().agent).toMatchObject({ availability: "OFFLINE", statusChangedAt: T2 });
    expect(() => agent.setAvailability("AVAILABLE", T2)).toThrow(InvalidStaffState);
  });
});

describe("Staff.updateProfile / deactivate", () => {
  test("updates profile fields, normalizes email, and skips updatedAt bump when unchanged", () => {
    const agent = Staff.register({ ...base, role: "AGENT", employeeCode: "EMP-01" });
    agent.updateProfile({ fullName: "Rina Agent", now: T1 });
    expect(agent.snapshot().updatedAt).toBe(T0);

    agent.updateProfile({ fullName: " Rina P. ", email: "RINA2@BNI.CO.ID", employeeCode: " EMP-02 ", now: T1 });
    expect(agent.snapshot()).toMatchObject({
      fullName: "Rina P.",
      email: "rina2@bni.co.id",
      updatedAt: T1,
      agent: { employeeCode: "EMP-02" },
    });
  });

  test("rejects employeeCode on ADMIN", () => {
    const admin = Staff.register({ ...base, role: "ADMIN" });
    expect(() => admin.updateProfile({ employeeCode: "EMP-99", now: T1 })).toThrow(InvalidStaffInput);
  });

  test("deactivate takes an AVAILABLE agent OFFLINE and is idempotent", () => {
    const agent = Staff.register({ ...base, role: "AGENT", employeeCode: "EMP-01" });
    agent.setAvailability("AVAILABLE", T0);
    agent.deactivate(T1);
    expect(agent.snapshot()).toMatchObject({
      isActive: false,
      updatedAt: T1,
      agent: { availability: "OFFLINE", statusChangedAt: T1 },
    });

    agent.deactivate(T2);
    expect(agent.snapshot().updatedAt).toBe(T1);
  });
});
