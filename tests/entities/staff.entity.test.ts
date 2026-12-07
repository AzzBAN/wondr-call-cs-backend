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
    expect(() => admin.releaseFromCall("CONVERSATION_OVER", T1, { gone: false })).toThrow(NotAnAgent);
    expect(() => admin.forceOffline(T1)).toThrow(NotAnAgent);
    expect(() => admin.markDisconnected(T1)).toThrow(NotAnAgent);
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

  const busyAgent = () => {
    const agent = Staff.register({ ...base, role: "AGENT", employeeCode: "EMP-01" });
    agent.setAvailability("AVAILABLE", T0);
    agent.claimForCall(T1);
    return agent;
  };
  const availability = (staff: Staff) => staff.snapshot().agent?.availability;

  test("releaseFromCall sends the agent where the reason says (PRD §5.2.A)", () => {
    const cases = [
      ["CONVERSATION_OVER", "WRAP_UP"],
      ["RING_ENDED", "AVAILABLE"],
      ["RING_TIMEOUT", "AWAY"],
    ] as const;
    for (const [reason, expected] of cases) {
      const agent = busyAgent();
      agent.releaseFromCall(reason, T2, { gone: false });
      expect(agent.snapshot().agent).toMatchObject({ availability: expected, statusChangedAt: T2 });
    }
  });

  test("an agent whose browser is gone goes OFFLINE whatever the reason", () => {
    for (const reason of ["CONVERSATION_OVER", "RING_ENDED", "RING_TIMEOUT"] as const) {
      const agent = busyAgent();
      agent.releaseFromCall(reason, T2, { gone: true });
      expect(availability(agent)).toBe("OFFLINE");
    }
  });

  test("an agent deactivated mid-call stays BUSY until released, then goes OFFLINE whatever the reason", () => {
    for (const reason of ["CONVERSATION_OVER", "RING_ENDED", "RING_TIMEOUT"] as const) {
      const agent = busyAgent();
      agent.deactivate(T1);
      expect(availability(agent)).toBe("BUSY");
      agent.releaseFromCall(reason, T2, { gone: false });
      expect(agent.snapshot().agent).toMatchObject({ availability: "OFFLINE", statusChangedAt: T2 });
      expect(() => agent.setAvailability("AVAILABLE", T2)).toThrow(InvalidStaffState);
    }
  });

  test("releaseFromCall leaves an agent that is not BUSY alone (the call may have been released already)", () => {
    const agent = Staff.register({ ...base, role: "AGENT", employeeCode: "EMP-01" });
    agent.setAvailability("AWAY", T1);
    agent.releaseFromCall("CONVERSATION_OVER", T2, { gone: false });
    expect(agent.snapshot().agent).toMatchObject({ availability: "AWAY", statusChangedAt: T1 });
  });

  test("from WRAP_UP the agent may pick AVAILABLE (Ready Now), AWAY or OFFLINE; BUSY and WRAP_UP cannot be chosen", () => {
    for (const next of ["AVAILABLE", "AWAY", "OFFLINE"] as const) {
      const agent = busyAgent();
      agent.releaseFromCall("CONVERSATION_OVER", T2, { gone: false });
      agent.setAvailability(next, T2);
      expect(availability(agent)).toBe(next);
    }
    const agent = busyAgent();
    agent.releaseFromCall("CONVERSATION_OVER", T2, { gone: false });
    expect(() => agent.setAvailability("BUSY" as never, T2)).toThrow(InvalidStaffState);
    expect(() => agent.setAvailability("WRAP_UP" as never, T2)).toThrow(InvalidStaffState);
    expect(() => agent.claimForCall(T2)).toThrow(InvalidStaffState); // WRAP_UP is not dispatchable
  });

  test("endWrapUp: AVAILABLE, or OFFLINE when gone or inactive; nothing outside WRAP_UP", () => {
    const wrapUp = () => {
      const agent = busyAgent();
      agent.releaseFromCall("CONVERSATION_OVER", T1, { gone: false });
      return agent;
    };
    const ready = wrapUp();
    ready.endWrapUp(T2, { gone: false });
    expect(ready.snapshot().agent).toMatchObject({ availability: "AVAILABLE", statusChangedAt: T2 });
    const gone = wrapUp();
    gone.endWrapUp(T2, { gone: true });
    expect(availability(gone)).toBe("OFFLINE");
    const away = Staff.register({ ...base, role: "AGENT", employeeCode: "EMP-01" });
    away.setAvailability("AWAY", T1);
    away.endWrapUp(T2, { gone: false });
    expect(away.snapshot().agent).toMatchObject({ availability: "AWAY", statusChangedAt: T1 });
  });

  test("markDisconnected only takes AVAILABLE agents OFFLINE; markAbsent also takes WRAP_UP; forceOffline takes any", () => {
    const states = (act: (s: Staff) => void) =>
      (["OFFLINE", "AVAILABLE", "AWAY", "BUSY", "WRAP_UP"] as const).map((from) => {
        const agent = Staff.register({ ...base, role: "AGENT", employeeCode: "EMP-01" });
        if (from === "AVAILABLE" || from === "BUSY" || from === "WRAP_UP") agent.setAvailability("AVAILABLE", T0);
        if (from === "AWAY") agent.setAvailability("AWAY", T0);
        if (from === "BUSY" || from === "WRAP_UP") agent.claimForCall(T0);
        if (from === "WRAP_UP") agent.releaseFromCall("CONVERSATION_OVER", T0, { gone: false });
        act(agent);
        return `${from}->${availability(agent)}`;
      });
    expect(states((s) => s.markDisconnected(T2))).toEqual(["OFFLINE->OFFLINE", "AVAILABLE->OFFLINE", "AWAY->AWAY", "BUSY->BUSY", "WRAP_UP->WRAP_UP"]);
    expect(states((s) => s.markAbsent(T2))).toEqual(["OFFLINE->OFFLINE", "AVAILABLE->OFFLINE", "AWAY->AWAY", "BUSY->BUSY", "WRAP_UP->OFFLINE"]);
    expect(states((s) => s.forceOffline(T2))).toEqual(["OFFLINE->OFFLINE", "AVAILABLE->OFFLINE", "AWAY->OFFLINE", "BUSY->OFFLINE", "WRAP_UP->OFFLINE"]);
  });

  test("recordLogin sets last_login_at only", () => {
    const staff = Staff.register({ ...base, role: "ADMIN" });
    staff.recordLogin(T2);
    expect(staff.snapshot()).toMatchObject({ lastLoginAt: T2, updatedAt: T0 });
  });
});

describe("SUPERVISOR role", () => {
  test("has no employee code and no agent profile, like ADMIN", () => {
    const supervisor = Staff.register({ ...base, role: "SUPERVISOR" });
    expect(supervisor.snapshot().agent).toBeNull();
    expect(() => Staff.register({ ...base, role: "SUPERVISOR", employeeCode: "EMP-01" })).toThrow(InvalidStaffInput);
    expect(() => supervisor.setAvailability("AVAILABLE", T1)).toThrow(NotAnAgent);
  });

  test("error texts name the actual role", () => {
    expect(() => Staff.register({ ...base, role: "SUPERVISOR", employeeCode: "EMP-01" })).toThrow("The SUPERVISOR role has no employeeCode");
    const supervisor = Staff.register({ ...base, role: "SUPERVISOR" });
    expect(() => supervisor.updateProfile({ employeeCode: "EMP-9", now: T1 })).toThrow("The SUPERVISOR role has no employeeCode");
    expect(() => Staff.register({ ...base, role: "ADMIN", employeeCode: "EMP-01" })).toThrow("The ADMIN role has no employeeCode");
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
