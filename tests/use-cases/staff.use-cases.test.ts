import { describe, expect, test } from "bun:test";
import { Staff, toStaffSummary } from "../../src/entities/staff.entity";
import { DuplicateStaff, InvalidStaffInput } from "../../src/entities/staff.errors";
import type { ListStaffParams, StaffRepository } from "../../src/repositories/staff.repo";
import type { Transaction, Tx } from "../../src/repositories/types";
import { makeStaffUseCases } from "../../src/use-cases/staff.use-cases";

const T0 = new Date("2026-12-02T08:00:00Z");
const tx = {} as Tx; // fakes ignore it

/** In-memory stand-in for the Oracle staffRepository, with the unique email constraint. */
class FakeStaffRepository implements StaffRepository {
  rows = new Map<number, Staff>();
  nextId = 1;

  async findById(_tx: Tx, id: number) {
    const s = this.rows.get(id);
    return s ? Staff.restore(s.snapshot()) : null;
  }
  async save(_tx: Tx, staff: Staff) {
    if (staff.id === null) {
      if ([...this.rows.values()].some((s) => s.email === staff.email)) throw new DuplicateStaff(staff.email);
      staff.markSaved(this.nextId++);
    }
    this.rows.set(staff.id!, Staff.restore(staff.snapshot()));
  }
  async list({ role, page, pageSize }: ListStaffParams) {
    const items = [...this.rows.values()].filter((s) => role === null || s.role === role).map(toStaffSummary);
    return { items, page, pageSize, total: items.length };
  }
  async findSummaryById(id: number) {
    const s = this.rows.get(id);
    return s ? toStaffSummary(s) : null;
  }
}

function make() {
  const staffRepository = new FakeStaffRepository();
  const hashed: string[] = [];
  const passwordHasher = {
    async hash(plain: string) {
      hashed.push(plain);
      return `hashed:${plain.length}`;
    },
  };
  const transaction: Transaction = (fn) => fn(tx);
  return { staffRepository, hashed, ...makeStaffUseCases({ staffRepository, passwordHasher, transaction, clock: () => T0 }) };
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
