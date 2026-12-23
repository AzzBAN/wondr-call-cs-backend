import { Staff, toStaffSummary, type AgentAvailability } from "../../src/entities/staff/staff.entity";
import { DuplicateStaff } from "../../src/entities/staff/staff.errors";
import type { ListStaffParams, StaffRepository } from "../../src/repositories/staff.repo";
import type { Tx } from "../../src/repositories/types";
import { conflict } from "../../src/shared/app-error";

/** In-memory stand-in for the Oracle staffRepository, with unique email and conditional availability checks. */
export class FakeStaffRepository implements StaffRepository {
  rows = new Map<number, Staff>();
  nextId = 1;
  nextCode = 1;
  /** Simulates another request changing agent availability before save() runs. */
  conflictOnNextSave = false;
  /** AGENT_STATUS_LOG rows, written when save() changes the availability (and for a new agent). */
  statusLog: { agentId: number; status: AgentAvailability; at: Date }[] = [];
  /** Every save, as "staff:<id>", in order. Share one array with the call fake to check the lock order. */
  journal: string[] = [];
  /** How to take back each write, newest last. The fake transaction runs these on rollback (see transaction.fake.ts). */
  undo: (() => void)[] = [];

  async findById(_tx: Tx, id: number): Promise<Staff | null> {
    const s = this.rows.get(id);
    return s ? Staff.restore(s.snapshot()) : null;
  }

  async findByEmail(_tx: Tx, email: string): Promise<Staff | null> {
    const wanted = email.trim().toLowerCase();
    const hit = [...this.rows.values()].find((s) => s.email === wanted);
    return hit ? Staff.restore(hit.snapshot()) : null;
  }

  async listAgentIds(_tx: Tx, { availabilities, since }: { availabilities: readonly AgentAvailability[]; since?: Date }): Promise<number[]> {
    return [...this.rows.values()]
      .filter((s) => {
        const agent = s.snapshot().agent;
        if (!agent || !availabilities.includes(agent.availability)) return false;
        return since === undefined || agent.statusChangedAt.getTime() <= since.getTime();
      })
      .sort((a, b) => a.snapshot().agent!.statusChangedAt.getTime() - b.snapshot().agent!.statusChangedAt.getTime() || a.id! - b.id!)
      .map((s) => s.id!);
  }

  /** The CALL_EVENT side of findIdlestAvailableAgent's cooldown check; null (default) = nobody rejected anything. */
  hasRejected: ((callId: number, agentId: number, since: Date) => boolean) | null = null;

  /** Ids of active AVAILABLE agents (what findNextQueued's join sees). */
  availableAgentIds(): number[] {
    return [...this.rows.values()].filter((s) => s.snapshot().isActive && s.snapshot().agent?.availability === "AVAILABLE").map((s) => s.id!);
  }

  async findIdlestAvailableAgent(_tx: Tx, notRejecting?: { callId: number; since: Date }): Promise<Staff | null> {
    const candidates = [...this.rows.values()].filter((s) => {
      const snap = s.snapshot();
      if (!snap.isActive || snap.agent?.availability !== "AVAILABLE") return false;
      return !notRejecting || !this.hasRejected?.(notRejecting.callId, s.id!, notRejecting.since);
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
      // Like the AGENT.employee_code DEFAULT: only agents take a number.
      staff.markSaved(this.nextId++, snap.agent ? `AGT-${String(this.nextCode++).padStart(6, "0")}` : undefined);
      this.journal.push(`staff:${staff.id}`);
      const logged = snap.agent ? { agentId: staff.id!, status: snap.agent.availability, at: snap.agent.statusChangedAt } : null;
      if (logged) this.statusLog.push(logged);
      const id = staff.id!;
      this.undo.push(() => {
        this.rows.delete(id);
        this.statusLog = this.statusLog.filter((l) => l !== logged);
      });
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

    this.journal.push(`staff:${snap.id}`);
    const logged = snap.agent && snap.agent.availability !== staff.availabilityWhenLoaded ? { agentId: snap.id, status: snap.agent.availability, at: snap.agent.statusChangedAt } : null;
    if (logged) this.statusLog.push(logged);
    this.undo.push(() => {
      if (current) this.rows.set(snap.id!, current);
      this.statusLog = this.statusLog.filter((l) => l !== logged);
    });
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
