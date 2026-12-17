import {
  Staff,
  toStaffSummary,
  type ManualAgentAvailability,
  type StaffRole,
  type StaffSummary,
} from "../entities/staff/staff.entity";
import type { StaffRefreshTokenRepository } from "../repositories/staff-refresh-tokens.repo";
import type { ListStaffParams, StaffRepository } from "../repositories/staff.repo";
import type { Transaction } from "../repositories/types";
import { notFound } from "../shared/app-error";
import type { AgentPresence } from "../shared/agent-presence";
import type { Page } from "../shared/page";
import type { PasswordHasher } from "../shared/password";
import type { AppEventBus } from "./app-events";
import { isConflictError, makeUnitOfWork, saveStaff } from "./unit-of-work";
export type CreateStaffInput = {
  fullName: string;
  email: string;
  /** Plain password; only its hash is stored. Never logged. */
  password: string;
  role: StaffRole;
  /** Required for AGENT, must be absent for ADMIN (spec rule #10). */
  employeeCode?: string | null;
};

export type UpdateStaffInput = {
  id: number;
  fullName?: string;
  email?: string;
  /** Plain password; only its hash is stored. Never logged. */
  password?: string;
  employeeCode?: string;
  isActive?: boolean;
};

export type SetAvailabilityInput = {
  staffId: number;
  availability: ManualAgentAvailability;
};

export interface StaffUseCases {
  /** POST /api/staff: creates a staff account (and its AGENT profile for agents). Duplicate email → 409. */
  createStaff(input: CreateStaffInput): Promise<StaffSummary>;
  /** GET /api/staff: paged search by exact email or employee code, or part of the name. */
  listStaff(params: ListStaffParams): Promise<Page<StaffSummary>>;
  /** GET /api/staff/:id. Throws 404 when unknown. */
  getStaff(input: { id: number }): Promise<StaffSummary>;
  /** PATCH /api/staff/:id: updates profile fields and/or active state. Duplicate email → 409, unknown id → 404. */
  updateStaff(input: UpdateStaffInput): Promise<StaffSummary>;
  /** DELETE /api/staff/:id: soft-deactivates a staff account (`is_active = false`, spec §4). Unknown id → 404. */
  deactivateStaff(input: { id: number }): Promise<StaffSummary>;
  /**
   * PUT /api/staff/me/availability: changes the logged-in agent's manual availability (`OFFLINE`, `AVAILABLE`,
   * `AWAY`). From WRAP_UP all three are allowed ("Ready Now" = AVAILABLE); BUSY and WRAP_UP cannot be chosen.
   */
  setMyAvailability(input: SetAvailabilityInput): Promise<StaffSummary>;

  // ---- internal: sweeps and signaling (not HTTP routes)
  /**
   * Sweep: every agent in WRAP_UP for at least `wrapUpMs` goes to AVAILABLE, or OFFLINE when their browser is
   * gone. One transaction per agent; a conflict (the agent moved meanwhile) skips that agent. Returns how many changed.
   */
  finishWrapUps(): Promise<number>;
  /**
   * The agent's last socket stayed closed past the grace period: AVAILABLE -> OFFLINE so calls are not routed
   * to a dead browser. Other states are untouched; does nothing when the agent reconnected meanwhile.
   */
  markAgentDisconnected(input: { staffId: number }): Promise<void>;
  /**
   * Once after startup (sockets are gone after a restart): every AVAILABLE or WRAP_UP agent without a connected
   * browser goes OFFLINE. Returns how many changed.
   */
  takeAbsentAgentsOffline(): Promise<number>;
}

export type StaffUseCaseDeps = {
  staffRepository: StaffRepository;
  /** Revokes active refresh sessions when an account's password changes or it is deactivated. */
  staffRefreshTokenRepository?: Pick<StaffRefreshTokenRepository, "revokeAllForStaff">;
  passwordHasher: PasswordHasher;
  transaction: Transaction;
  clock: () => Date;
  /** After-commit announcements: AGENT_CHANGED for every availability change. */
  bus: AppEventBus;
  /** Which agents have a browser connected. */
  presence: Pick<AgentPresence, "isConnected" | "isGone">;
  /** How long an agent stays in WRAP_UP before the sweep frees them. */
  wrapUpMs?: number;
  /** Tries to hand a waiting call to the agent that just became AVAILABLE. Failures are logged, never raised. */
  onAgentAvailable?: () => Promise<unknown>;
};

const DEFAULT_WRAP_UP_MS = 30_000;

export function makeStaffUseCases({
  staffRepository,
  staffRefreshTokenRepository,
  passwordHasher,
  transaction,
  clock,
  bus,
  presence,
  wrapUpMs = DEFAULT_WRAP_UP_MS,
  onAgentAvailable,
}: StaffUseCaseDeps): StaffUseCases {
  const unitOfWork = makeUnitOfWork({ transaction, bus, dispatch: onAgentAvailable });

  /**
   * One agent, own transaction: load again (the list may be stale), check it is still in the state the sweep is
   * about, change it. A conflict means another request moved the agent first; that agent is skipped.
   */
  async function changeAgent(staffId: number, change: (staff: Staff, now: Date) => void): Promise<boolean> {
    try {
      return await unitOfWork.run(async (tx, unit) => {
        const staff = await staffRepository.findById(tx, staffId);
        if (!staff || staff.snapshot().agent === null) return false;
        const before = staff.availability;
        change(staff, clock());
        if (staff.availability === before) return false;
        await saveStaff(tx, unit, staffRepository, staff);
        return true;
      });
    } catch (err) {
      if (isConflictError(err)) return false;
      throw err;
    }
  }

  const useCases: StaffUseCases = {
    async createStaff({ password, ...profile }) {
      // Hash before opening the transaction: BCrypt is slow and must not hold a DB connection.
      const passwordHash = await passwordHasher.hash(password);
      return unitOfWork.run(async (tx, unit) => {
        const staff = Staff.register({ ...profile, passwordHash, now: clock() });
        await saveStaff(tx, unit, staffRepository, staff);
        return toStaffSummary(staff);
      });
    },

    listStaff(params) {
      return staffRepository.list(params);
    },

    async getStaff({ id }) {
      const staff = await staffRepository.findSummaryById(id);
      if (!staff) throw notFound("Staff not found");
      return staff;
    },

    async updateStaff({ id, password, ...patch }) {
      const passwordHash = password !== undefined ? await passwordHasher.hash(password) : undefined;
      return unitOfWork.run(async (tx, unit) => {
        const staff = await staffRepository.findById(tx, id);
        if (!staff) throw notFound("Staff not found");
        const now = clock();
        staff.updateProfile({ ...patch, passwordHash, now });
        await saveStaff(tx, unit, staffRepository, staff);
        if (passwordHash !== undefined || patch.isActive === false) {
          await staffRefreshTokenRepository?.revokeAllForStaff(tx, { staffId: id, revokedAt: now });
        }
        return toStaffSummary(staff);
      });
    },

    async deactivateStaff({ id }) {
      return unitOfWork.run(async (tx, unit) => {
        const staff = await staffRepository.findById(tx, id);
        if (!staff) throw notFound("Staff not found");
        const now = clock();
        staff.deactivate(now);
        await saveStaff(tx, unit, staffRepository, staff);
        await staffRefreshTokenRepository?.revokeAllForStaff(tx, { staffId: id, revokedAt: now });
        return toStaffSummary(staff);
      });
    },

    async setMyAvailability({ staffId, availability }) {
      return unitOfWork.run(async (tx, unit) => {
        const staff = await staffRepository.findById(tx, staffId);
        if (!staff) throw notFound("Staff not found");
        staff.setAvailability(availability, clock());
        if (staff.availability !== staff.availabilityWhenLoaded) await saveStaff(tx, unit, staffRepository, staff);
        // "Ready Now" while already AVAILABLE is a harmless way to nudge a queue that is waiting.
        if (availability === "AVAILABLE") unit.requestDispatch();
        return toStaffSummary(staff);
      });
    },

    async finishWrapUps() {
      const cutoff = new Date(clock().getTime() - wrapUpMs);
      const ids = await transaction((tx) => staffRepository.listAgentIds(tx, { availabilities: ["WRAP_UP"], since: cutoff }));
      let count = 0;
      for (const id of ids) {
        const changed = await changeAgent(id, (staff, now) => {
          // Reloaded: only an agent still in WRAP_UP since the cutoff is finished (they may have chosen "Ready Now" meanwhile).
          const agent = staff.snapshot().agent;
          if (agent?.availability === "WRAP_UP" && agent.statusChangedAt.getTime() <= cutoff.getTime()) staff.endWrapUp(now, { gone: presence.isGone(id) });
        });
        if (changed) count++;
      }
      return count;
    },

    async markAgentDisconnected({ staffId }) {
      await changeAgent(staffId, (staff, now) => {
        if (!presence.isConnected(staffId)) staff.markDisconnected(now); // back in time: nothing to do
      });
    },

    async takeAbsentAgentsOffline() {
      const ids = await transaction((tx) => staffRepository.listAgentIds(tx, { availabilities: ["AVAILABLE", "WRAP_UP"] }));
      let count = 0;
      for (const id of ids) {
        if (presence.isConnected(id)) continue;
        const changed = await changeAgent(id, (staff, now) => {
          if (!presence.isConnected(id)) staff.markAbsent(now);
        });
        if (changed) count++;
      }
      return count;
    },
  };
  return Object.freeze(useCases);
}
