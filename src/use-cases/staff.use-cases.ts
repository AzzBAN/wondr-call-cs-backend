import {
  Staff,
  toStaffSummary,
  type ManualAgentAvailability,
  type StaffRole,
  type StaffSummary,
} from "../entities/staff/staff.entity";
import type { ListStaffParams, StaffRepository } from "../repositories/staff.repo";
import type { Transaction } from "../repositories/types";
import { notFound } from "../shared/app-error";
import { logger } from "../shared/logger";
import type { Page } from "../shared/page";
import type { PasswordHasher } from "../shared/password";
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
  /** PUT /api/staff/me/availability: changes the logged-in agent's manual availability (`OFFLINE`, `AVAILABLE`, `AWAY`). */
  setMyAvailability(input: SetAvailabilityInput): Promise<StaffSummary>;
}

export type StaffUseCaseDeps = {
  staffRepository: StaffRepository;
  passwordHasher: PasswordHasher;
  transaction: Transaction;
  clock: () => Date;
  onAgentAvailable?: () => Promise<void>;
};

export function makeStaffUseCases({ staffRepository, passwordHasher, transaction, clock, onAgentAvailable }: StaffUseCaseDeps): StaffUseCases {
  const useCases: StaffUseCases = {
    async createStaff({ password, ...profile }) {
      // Hash before opening the transaction: BCrypt is slow and must not hold a DB connection.
      const passwordHash = await passwordHasher.hash(password);
      return transaction(async (tx) => {
        const staff = Staff.register({ ...profile, passwordHash, now: clock() });
        await staffRepository.save(tx, staff);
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
      return transaction(async (tx) => {
        const staff = await staffRepository.findById(tx, id);
        if (!staff) throw notFound("Staff not found");
        staff.updateProfile({ ...patch, passwordHash, now: clock() });
        await staffRepository.save(tx, staff);
        return toStaffSummary(staff);
      });
    },

    async deactivateStaff({ id }) {
      return transaction(async (tx) => {
        const staff = await staffRepository.findById(tx, id);
        if (!staff) throw notFound("Staff not found");
        staff.deactivate(clock());
        await staffRepository.save(tx, staff);
        return toStaffSummary(staff);
      });
    },

    async setMyAvailability({ staffId, availability }) {
      const summary = await transaction(async (tx) => {
        const staff = await staffRepository.findById(tx, staffId);
        if (!staff) throw notFound("Staff not found");
        staff.setAvailability(availability, clock());
        await staffRepository.save(tx, staff);
        return toStaffSummary(staff);
      });
      if (availability === "AVAILABLE" && onAgentAvailable) {
        try {
          await onAgentAvailable();
        } catch (err) {
          logger.error("Dispatch after setMyAvailability failed", err);
        }
      }
      return summary;
    },
  };
  return Object.freeze(useCases);
}
