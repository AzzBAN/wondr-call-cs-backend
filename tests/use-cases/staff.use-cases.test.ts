import { describe, expect, test } from "bun:test";
import { DuplicateStaff, InvalidStaffInput, InvalidStaffState, NotAnAgent } from "../../src/entities/staff/staff.errors";
import type { Tx } from "../../src/repositories/types";
import { makeAgentPresence } from "../../src/shared/agent-presence";
import { makeEventBus } from "../../src/shared/event-bus";
import { setupLogger } from "../../src/shared/logger";
import type { AppEvent } from "../../src/use-cases/app-events";
import { makeStaffUseCases } from "../../src/use-cases/staff.use-cases";
import { FakeStaffRefreshTokenRepository } from "../fakes/staff-refresh-token-repository.fake";
import { FakeStaffRepository } from "../fakes/staff-repository.fake";
import { makeFakeTransaction } from "../fakes/transaction.fake";

setupLogger("silent");

const T0 = new Date("2026-12-02T08:00:00Z");
const T1 = new Date("2026-12-02T08:05:00Z");
const tx = {} as Tx; // fakes ignore it

function make(opts: { onAgentAvailable?: () => Promise<void>; now?: () => Date; wrapUpMs?: number; graceMs?: number } = {}) {
  const staffRepository = new FakeStaffRepository();
  const staffRefreshTokenRepository = new FakeStaffRefreshTokenRepository();
  const hashed: string[] = [];
  const passwordHasher = {
    async hash(plain: string) {
      hashed.push(plain);
      return `hashed:${plain.length}`;
    },
  };
  const clock = opts.now ?? (() => T0);
  const bus = makeEventBus<AppEvent>();
  const published: AppEvent[] = [];
  bus.subscribe((event) => void published.push(event));
  const presence = makeAgentPresence({ graceMs: opts.graceMs ?? 15_000, clock });
  return {
    staffRepository,
    staffRefreshTokenRepository,
    hashed,
    published,
    presence,
    ...makeStaffUseCases({
      staffRepository,
      staffRefreshTokenRepository,
      passwordHasher,
      transaction: makeFakeTransaction({ staff: staffRepository, refreshTokens: staffRefreshTokenRepository }),
      clock,
      bus,
      presence,
      wrapUpMs: opts.wrapUpMs,
      onAgentAvailable: opts.onAgentAvailable,
    }),
  };
}
const AGENT = { fullName: "Rina", email: "rina@bni.co.id", password: "s3cret-pass", role: "AGENT" as const, employeeCode: "EMP-01" };

describe("createStaff", () => {
  test("stores only the password hash and returns a summary without it", async () => {
    const { createStaff, staffRepository, hashed } = make();
    const result = await createStaff(AGENT);
    expect(result).toEqual({
      id: 1,
      fullName: "Rina",
      email: "rina@bni.co.id",
      role: "AGENT",
      isActive: true,
      lastLoginAt: null,
      agent: { employeeCode: "EMP-01", availability: "OFFLINE", statusChangedAt: T0 },
    });
    expect(hashed).toEqual(["s3cret-pass"]);
    const stored = staffRepository.rows.get(1)!.snapshot();
    expect(stored.passwordHash).toBe("hashed:11");
    expect(JSON.stringify(result)).not.toContain("s3cret-pass");
  });

  test("duplicate email is a DuplicateStaff (409)", async () => {
    const { createStaff } = make();
    await createStaff(AGENT);
    await expect(createStaff({ ...AGENT, employeeCode: "EMP-02" })).rejects.toBeInstanceOf(DuplicateStaff);
  });

  test("ADMIN with an employee code is rejected and nothing is stored", async () => {
    const { createStaff, staffRepository } = make();
    await expect(createStaff({ ...AGENT, role: "ADMIN" })).rejects.toBeInstanceOf(InvalidStaffInput);
    expect(staffRepository.rows.size).toBe(0);
  });
});

describe("getStaff / listStaff", () => {
  test("getStaff returns the summary, or a 404", async () => {
    const { createStaff, getStaff } = make();
    await createStaff(AGENT);
    expect(await getStaff({ id: 1 })).toMatchObject({ email: "rina@bni.co.id" });
    await expect(getStaff({ id: 99 })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
  });

  test("listStaff filters by role", async () => {
    const { createStaff, listStaff } = make();
    await createStaff(AGENT);
    await createStaff({ fullName: "Budi", email: "budi@bni.co.id", password: "s3cret-pass", role: "ADMIN" });
    const admins = await listStaff({ q: null, role: "ADMIN", page: 1, pageSize: 20 });
    expect(admins.items.map((s) => s.email)).toEqual(["budi@bni.co.id"]);
  });
});

describe("updateStaff / deactivateStaff", () => {
  test("updates profile without rehashing password unless provided; hashes new password outside tx", async () => {
    let now = T0;
    const { createStaff, updateStaff, staffRepository, hashed } = make({ now: () => now });
    await createStaff(AGENT);
    hashed.length = 0;

    now = T1;
    const updated = await updateStaff({ id: 1, fullName: "Rina Putri", employeeCode: "EMP-99" });
    expect(updated).toMatchObject({ fullName: "Rina Putri", agent: { employeeCode: "EMP-99" } });
    expect(hashed).toEqual([]);

    await updateStaff({ id: 1, password: "new-password-123" });
    expect(hashed).toEqual(["new-password-123"]);
    expect(staffRepository.rows.get(1)!.snapshot().passwordHash).toBe("hashed:16");
  });

  test("revokes all active refresh tokens on password change or deactivation, but keeps them on profile edits", async () => {
    const { createStaff, updateStaff, deactivateStaff, staffRefreshTokenRepository } = make();
    await createStaff(AGENT);
    await createStaff({ fullName: "Budi", email: "budi@bni.co.id", password: "s3cret-pass", role: "ADMIN" });

    const hashOf = (n: string) => n.padEnd(64, "a");
    await staffRefreshTokenRepository.create(tx, { staffId: 1, tokenHash: hashOf("1"), expiresAt: T1, createdAt: T0 });
    await staffRefreshTokenRepository.create(tx, { staffId: 2, tokenHash: hashOf("2"), expiresAt: T1, createdAt: T0 });

    // Non-security profile edit leaves refresh tokens active.
    await updateStaff({ id: 1, fullName: "Rina Updated" });
    expect(staffRefreshTokenRepository.rows.get(1)!.revokedAt).toBeNull();

    // Password reset revokes staff 1's active refresh tokens only.
    await updateStaff({ id: 1, password: "rotated-password" });
    expect(staffRefreshTokenRepository.rows.get(1)!.revokedAt).toEqual(T0);
    expect(staffRefreshTokenRepository.rows.get(2)!.revokedAt).toBeNull();

    // Deactivation revokes staff 2's active refresh tokens.
    await deactivateStaff({ id: 2 });
    expect(staffRefreshTokenRepository.rows.get(2)!.revokedAt).toEqual(T0);
  });

  test("updateStaff maps duplicate email to DuplicateStaff and unknown id to 404", async () => {
    const { createStaff, updateStaff } = make();
    await createStaff(AGENT);
    await createStaff({ fullName: "Budi", email: "budi@bni.co.id", password: "s3cret-pass", role: "ADMIN" });

    await expect(updateStaff({ id: 1, email: "budi@bni.co.id" })).rejects.toBeInstanceOf(DuplicateStaff);
    await expect(updateStaff({ id: 99, fullName: "Ghost" })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
  });

  test("deactivateStaff soft-deactivates staff and sets idle agent OFFLINE", async () => {
    const { createStaff, setMyAvailability, deactivateStaff } = make();
    await createStaff(AGENT);
    await setMyAvailability({ staffId: 1, availability: "AVAILABLE" });

    const deactivated = await deactivateStaff({ id: 1 });
    expect(deactivated).toMatchObject({ isActive: false, agent: { availability: "OFFLINE" } });
    await expect(deactivateStaff({ id: 99 })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
  });
});

describe("setMyAvailability", () => {
  test("updates availability, triggers onAgentAvailable only for AVAILABLE, and isolates hook errors", async () => {
    let triggered = 0;
    let shouldThrow = false;
    const { createStaff, setMyAvailability } = make({
      onAgentAvailable: async () => {
        triggered++;
        if (shouldThrow) throw new Error("dispatch boom");
      },
    });
    await createStaff(AGENT);

    const avail = await setMyAvailability({ staffId: 1, availability: "AVAILABLE" });
    expect(avail.agent?.availability).toBe("AVAILABLE");
    expect(triggered).toBe(1);

    await setMyAvailability({ staffId: 1, availability: "AWAY" });
    expect(triggered).toBe(1);

    shouldThrow = true;
    const backOnline = await setMyAvailability({ staffId: 1, availability: "AVAILABLE" });
    expect(backOnline.agent?.availability).toBe("AVAILABLE");
    expect(triggered).toBe(2);
  });

  test("rejects ADMIN with NotAnAgent and BUSY agent with InvalidStaffState", async () => {
    const { createStaff, setMyAvailability, staffRepository } = make();
    await createStaff({ fullName: "Budi", email: "budi@bni.co.id", password: "s3cret-pass", role: "ADMIN" });
    await expect(setMyAvailability({ staffId: 1, availability: "AVAILABLE" })).rejects.toBeInstanceOf(NotAnAgent);

    await createStaff(AGENT);
    await setMyAvailability({ staffId: 2, availability: "AVAILABLE" });
    const busy = await staffRepository.findById(tx, 2);
    busy!.claimForCall(T1);
    await staffRepository.save(tx, busy!);
    await expect(setMyAvailability({ staffId: 2, availability: "OFFLINE" })).rejects.toBeInstanceOf(InvalidStaffState);
  });

  test("findIdlestAvailableAgent picks oldest statusChangedAt among active AVAILABLE agents", async () => {
    let now = T1;
    const { createStaff, setMyAvailability, staffRepository } = make({ now: () => now });
    await createStaff(AGENT);
    await setMyAvailability({ staffId: 1, availability: "AVAILABLE" }); // T1

    now = T0;
    await createStaff({ ...AGENT, email: "andi@bni.co.id", employeeCode: "EMP-02" });
    await setMyAvailability({ staffId: 2, availability: "AVAILABLE" }); // T0 (older)

    const idlest = await staffRepository.findIdlestAvailableAgent(tx);
    expect(idlest?.id).toBe(2);
  });
});

describe("SUPERVISOR accounts", () => {
  test("a supervisor has no agent profile and no employee code", async () => {
    const { createStaff, staffRepository } = make();
    const supervisor = await createStaff({ fullName: "Sari", email: "sari@bni.co.id", password: "s3cret-pass", role: "SUPERVISOR" });
    expect(supervisor).toMatchObject({ role: "SUPERVISOR", agent: null });
    expect(staffRepository.statusLog).toEqual([]);
    await expect(createStaff({ fullName: "Tono", email: "tono@bni.co.id", password: "s3cret-pass", role: "SUPERVISOR", employeeCode: "EMP-9" })).rejects.toBeInstanceOf(InvalidStaffInput);
  });
});

describe("AGENT_STATUS_LOG and AGENT_CHANGED", () => {
  test("a new agent logs OFFLINE; every availability change logs one row and announces one AGENT_CHANGED", async () => {
    let now = T0;
    const { createStaff, setMyAvailability, staffRepository, published } = make({ now: () => now });
    await createStaff(AGENT);
    expect(staffRepository.statusLog).toEqual([{ agentId: 1, status: "OFFLINE", at: T0 }]);
    expect(published).toEqual([]); // a new account is not an availability change

    now = T1;
    await setMyAvailability({ staffId: 1, availability: "AVAILABLE" });
    await setMyAvailability({ staffId: 1, availability: "AVAILABLE" }); // no change
    await setMyAvailability({ staffId: 1, availability: "AWAY" });
    expect(staffRepository.statusLog.map((l) => l.status)).toEqual(["OFFLINE", "AVAILABLE", "AWAY"]);
    expect(published.map((e) => e.type === "AGENT_CHANGED" && e.staff.agent?.availability)).toEqual(["AVAILABLE", "AWAY"]);
  });

  test("deactivating an AVAILABLE agent logs and announces the move to OFFLINE; a profile edit announces nothing", async () => {
    const { createStaff, setMyAvailability, updateStaff, deactivateStaff, published, staffRepository } = make();
    await createStaff(AGENT);
    await setMyAvailability({ staffId: 1, availability: "AVAILABLE" });
    published.length = 0;
    await updateStaff({ id: 1, fullName: "Rina Putri" });
    expect(published).toEqual([]);
    await deactivateStaff({ id: 1 });
    expect(published).toHaveLength(1);
    expect(staffRepository.statusLog.at(-1)?.status).toBe("OFFLINE");
  });

  test("nothing is announced or logged when the save fails", async () => {
    const { createStaff, setMyAvailability, staffRepository, published } = make();
    await createStaff(AGENT);
    published.length = 0;
    staffRepository.conflictOnNextSave = true;
    await expect(setMyAvailability({ staffId: 1, availability: "AVAILABLE" })).rejects.toMatchObject({ status: 409 });
    expect(published).toEqual([]);
    expect(staffRepository.statusLog).toHaveLength(1);
  });
});

describe("WRAP_UP", () => {
  async function wrapUpAgent(h: ReturnType<typeof make>, id: number) {
    const staff = await h.staffRepository.findById(tx, id);
    staff!.setAvailability("AVAILABLE", T0);
    staff!.claimForCall(T0);
    staff!.releaseFromCall("CONVERSATION_OVER", T0, { gone: false });
    await h.staffRepository.save(tx, staff!);
  }

  test("an agent in WRAP_UP may choose Ready Now (AVAILABLE), AWAY or OFFLINE, which also asks for a dispatch", async () => {
    let dispatches = 0;
    const h = make({ onAgentAvailable: async () => void dispatches++ });
    await h.createStaff(AGENT);
    await wrapUpAgent(h, 1);
    await h.setMyAvailability({ staffId: 1, availability: "AVAILABLE" });
    expect(h.staffRepository.rows.get(1)!.snapshot().agent?.availability).toBe("AVAILABLE");
    expect(dispatches).toBe(1);
  });

  test("finishWrapUps frees agents whose buffer is over and leaves the others", async () => {
    let now = T0;
    const h = make({ now: () => now, wrapUpMs: 30_000 });
    await h.createStaff(AGENT);
    await h.createStaff({ ...AGENT, email: "andi@bni.co.id", employeeCode: "EMP-02" });
    await wrapUpAgent(h, 1); // wrap-up since T0
    now = new Date(T0.getTime() + 20_000);
    const late = await h.staffRepository.findById(tx, 2);
    late!.setAvailability("AVAILABLE", now);
    late!.claimForCall(now);
    late!.releaseFromCall("CONVERSATION_OVER", now, { gone: false }); // wrap-up since +20 s
    await h.staffRepository.save(tx, late!);
    h.published.length = 0;

    now = new Date(T0.getTime() + 35_000);
    expect(await h.finishWrapUps()).toBe(1);
    expect(h.staffRepository.rows.get(1)!.snapshot().agent?.availability).toBe("AVAILABLE");
    expect(h.staffRepository.rows.get(2)!.snapshot().agent?.availability).toBe("WRAP_UP");
    expect(h.published.map((e) => e.type)).toEqual(["AGENT_CHANGED"]);

    now = new Date(T0.getTime() + 55_000);
    expect(await h.finishWrapUps()).toBe(1);
    expect(await h.finishWrapUps()).toBe(0);
  });

  test("an agent whose browser is gone is taken OFFLINE instead; an agent that never connected is not 'gone'", async () => {
    let now = T0;
    const h = make({ now: () => now, wrapUpMs: 30_000, graceMs: 15_000 });
    await h.createStaff(AGENT);
    await h.createStaff({ ...AGENT, email: "andi@bni.co.id", employeeCode: "EMP-02" });
    await wrapUpAgent(h, 1);
    await wrapUpAgent(h, 2);
    h.presence.connected(1);
    h.presence.disconnected(1); // agent 1 had a browser, agent 2 never did (Postman)
    now = new Date(T0.getTime() + 40_000);

    expect(await h.finishWrapUps()).toBe(2);
    expect(h.staffRepository.rows.get(1)!.snapshot().agent?.availability).toBe("OFFLINE");
    expect(h.staffRepository.rows.get(2)!.snapshot().agent?.availability).toBe("AVAILABLE");
  });

  test("an agent that pressed Ready Now (or moved on) between the list and their transaction is left alone", async () => {
    let now = T0;
    const h = make({ now: () => now, wrapUpMs: 30_000 });
    await h.createStaff(AGENT);
    await wrapUpAgent(h, 1);
    now = new Date(T0.getTime() + 40_000);
    const original = h.staffRepository.listAgentIds.bind(h.staffRepository);
    h.staffRepository.listAgentIds = async (t, filter) => {
      const ids = await original(t, filter);
      await h.setMyAvailability({ staffId: 1, availability: "AWAY" });
      return ids;
    };
    expect(await h.finishWrapUps()).toBe(0);
    expect(h.staffRepository.rows.get(1)!.snapshot().agent?.availability).toBe("AWAY");
  });

  test("a conflict on one agent skips only that agent", async () => {
    let now = T0;
    const h = make({ now: () => now, wrapUpMs: 30_000 });
    await h.createStaff(AGENT);
    await h.createStaff({ ...AGENT, email: "andi@bni.co.id", employeeCode: "EMP-02" });
    await wrapUpAgent(h, 1);
    await wrapUpAgent(h, 2);
    now = new Date(T0.getTime() + 40_000);
    h.staffRepository.conflictOnNextSave = true;
    expect(await h.finishWrapUps()).toBe(1);
    expect(h.staffRepository.rows.get(1)!.snapshot().agent?.availability).toBe("WRAP_UP");
    expect(h.staffRepository.rows.get(2)!.snapshot().agent?.availability).toBe("AVAILABLE");
  });
});

describe("markAgentDisconnected", () => {
  test("AVAILABLE goes OFFLINE; BUSY, WRAP_UP and AWAY are untouched", async () => {
    const h = make();
    await h.createStaff(AGENT);
    await h.setMyAvailability({ staffId: 1, availability: "AVAILABLE" });
    await h.markAgentDisconnected({ staffId: 1 });
    expect(h.staffRepository.rows.get(1)!.snapshot().agent?.availability).toBe("OFFLINE");

    for (const state of ["AWAY", "BUSY", "WRAP_UP"] as const) {
      const staff = await h.staffRepository.findById(tx, 1);
      staff!.setAvailability("AVAILABLE", T0);
      if (state === "AWAY") staff!.setAvailability("AWAY", T0);
      if (state !== "AWAY") staff!.claimForCall(T0);
      if (state === "WRAP_UP") staff!.releaseFromCall("CONVERSATION_OVER", T0, { gone: false });
      await h.staffRepository.save(tx, staff!);
      await h.markAgentDisconnected({ staffId: 1 });
      expect(h.staffRepository.rows.get(1)!.snapshot().agent?.availability).toBe(state);
      const reset = await h.staffRepository.findById(tx, 1);
      reset!.forceOffline(T0);
      await h.staffRepository.save(tx, reset!);
    }
  });

  test("does nothing when the agent reconnected meanwhile, or for an unknown id or a supervisor", async () => {
    const h = make();
    await h.createStaff(AGENT);
    await h.createStaff({ fullName: "Sari", email: "sari@bni.co.id", password: "s3cret-pass", role: "SUPERVISOR" });
    await h.setMyAvailability({ staffId: 1, availability: "AVAILABLE" });
    h.presence.connected(1);
    await h.markAgentDisconnected({ staffId: 1 });
    expect(h.staffRepository.rows.get(1)!.snapshot().agent?.availability).toBe("AVAILABLE");
    await h.markAgentDisconnected({ staffId: 99 });
    await h.markAgentDisconnected({ staffId: 2 });
  });

  test("an agent that became BUSY in the meantime (conflict) is not touched", async () => {
    const h = make();
    await h.createStaff(AGENT);
    await h.setMyAvailability({ staffId: 1, availability: "AVAILABLE" });
    h.staffRepository.conflictOnNextSave = true;
    await h.markAgentDisconnected({ staffId: 1 });
    expect(h.staffRepository.rows.get(1)!.snapshot().agent?.availability).toBe("AVAILABLE");
  });
});

describe("takeAbsentAgentsOffline", () => {
  test("AVAILABLE and WRAP_UP agents without a browser go OFFLINE; connected ones, BUSY and AWAY stay", async () => {
    const h = make();
    for (let i = 1; i <= 5; i++) await h.createStaff({ ...AGENT, email: `a${i}@bni.co.id`, employeeCode: `EMP-0${i}` });
    const set = async (id: number, change: (s: Awaited<ReturnType<typeof h.staffRepository.findById>> & object) => void) => {
      const staff = (await h.staffRepository.findById(tx, id))!;
      change(staff);
      await h.staffRepository.save(tx, staff);
    };
    await set(1, (s) => s.setAvailability("AVAILABLE", T0)); // absent
    await set(2, (s) => s.setAvailability("AVAILABLE", T0)); // connected
    await set(3, (s) => s.setAvailability("AWAY", T0));
    await set(4, (s) => (s.setAvailability("AVAILABLE", T0), s.claimForCall(T0))); // BUSY
    await set(5, (s) => (s.setAvailability("AVAILABLE", T0), s.claimForCall(T0), s.releaseFromCall("CONVERSATION_OVER", T0, { gone: false }))); // WRAP_UP
    h.presence.connected(2);
    h.published.length = 0;

    expect(await h.takeAbsentAgentsOffline()).toBe(2);
    const states = [1, 2, 3, 4, 5].map((id) => h.staffRepository.rows.get(id)!.snapshot().agent?.availability);
    expect(states).toEqual(["OFFLINE", "AVAILABLE", "AWAY", "BUSY", "OFFLINE"]);
    expect(h.published).toHaveLength(2);
  });
});
