import { Staff, toStaffSummary } from "../../src/entities/staff/staff.entity";
import { DuplicateStaff } from "../../src/entities/staff/staff.errors";
import type { ListStaffParams, StaffRepository } from "../../src/repositories/staff.repo";
import type { Tx } from "../../src/repositories/types";
import { conflict } from "../../src/shared/app-error";

/** In-memory stand-in for the Oracle staffRepository, with unique email and conditional availability checks. */
export class FakeStaffRepository implements StaffRepository {
  rows = new Map<number, Staff>();
  nextId = 1;
  /** Simulates another request changing agent availability before save() runs. */
  conflictOnNextSave = false;

  async findById(_tx: Tx, id: number): Promise<Staff | null> {
    const s = this.rows.get(id);
    return s ? Staff.restore(s.snapshot()) : null;
  }

  async findIdlestAvailableAgent(_tx: Tx): Promise<Staff | null> {
    const candidates = [...this.rows.values()].filter((s) => {
      const snap = s.snapshot();
      return snap.isActive && snap.agent?.availability === "AVAILABLE";
    });
    candidates.sort((a, b) => {
      const diff = a.snapshot().agent!.statusChangedAt.getTime() - b.snapshot().agent!.statusChangedAt.getTime();
      return diff !== 0 ? diff : a.id! - b.id!;
    });
    return candidates[0] ? Staff.restore(candidates[0].snapshot()) : null;
  }

  async save(_tx: Tx, staff: Staff): Promise<void> {
    const snap = staff.snapshot();
    const emailClash = [...this.rows.values()].some((s) => s.id !== snap.id && s.email === snap.email);
    if (emailClash) throw new DuplicateStaff(snap.email);

    if (snap.id === null) {
      staff.markSaved(this.nextId++);
      this.rows.set(staff.id!, Staff.restore(staff.snapshot()));
      return;
    }

    if (this.conflictOnNextSave) {
      this.conflictOnNextSave = false;
      throw conflict("Agent availability was changed by another request; reload and try again");
    }

    const current = this.rows.get(snap.id);
    if (snap.agent && current?.snapshot().agent && current.snapshot().agent!.availability !== staff.availabilityWhenLoaded) {
      throw conflict("Agent availability was changed by another request; reload and try again");
    }

    staff.markSaved(snap.id);
    this.rows.set(snap.id, Staff.restore(staff.snapshot()));
  }

  async list({ q, role, page, pageSize }: ListStaffParams) {
    const search = q?.toLowerCase() ?? null;
    const filtered = [...this.rows.values()]
      .filter((s) => {
        if (role !== null && s.role !== role) return false;
        if (search === null) return true;
        const snap = s.snapshot();
        return (
          snap.email === search ||
          snap.agent?.employeeCode === q ||
          snap.fullName.toLowerCase().includes(search)
        );
      })
      .map(toStaffSummary);
    return {
      items: filtered.slice((page - 1) * pageSize, page * pageSize),
      page,
      pageSize,
      total: filtered.length,
    };
  }

  async findSummaryById(id: number) {
    const s = this.rows.get(id);
    return s ? toStaffSummary(s) : null;
  }
}
