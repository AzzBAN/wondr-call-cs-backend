import { describe, expect, test } from "bun:test";
import { DuplicateStaff, InvalidStaffInput, InvalidStaffState, NotAnAgent } from "../../src/entities/staff/staff.errors";
import type { Transaction, Tx } from "../../src/repositories/types";
import { setupLogger } from "../../src/shared/logger";
import { makeStaffUseCases } from "../../src/use-cases/staff.use-cases";
import { FakeStaffRepository } from "../fakes/staff-repository.fake";

setupLogger("silent");

const T0 = new Date("2026-12-02T08:00:00Z");
const T1 = new Date("2026-12-02T08:05:00Z");
const tx = {} as Tx; // fakes ignore it

function make(opts: { onAgentAvailable?: () => Promise<void>; now?: () => Date } = {}) {
  const staffRepository = new FakeStaffRepository();
  const hashed: string[] = [];
  const passwordHasher = {
    async hash(plain: string) {
      hashed.push(plain);
      return `hashed:${plain.length}`;
    },
  };
  const transaction: Transaction = (fn) => fn(tx);
  return {
    staffRepository,
    hashed,
    ...makeStaffUseCases({
      staffRepository,
      passwordHasher,
      transaction,
      clock: opts.now ?? (() => T0),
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
      agent: { employeeCode: "EMP-01", availability: "OFFLINE" },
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
