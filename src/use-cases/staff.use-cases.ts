import { Staff, toStaffSummary, type StaffRole, type StaffSummary } from "../entities/staff.entity";
import type { ListStaffParams, StaffRepository } from "../repositories/staff.repo";
import type { Transaction } from "../repositories/types";
import { notFound } from "../shared/app-error";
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

export interface StaffUseCases {
  /** POST /api/staff: creates a staff account (and its AGENT profile for agents). Duplicate email → 409. */
  createStaff(input: CreateStaffInput): Promise<StaffSummary>;
  /** GET /api/staff: paged search by exact email or employee code, or part of the name. */
  listStaff(params: ListStaffParams): Promise<Page<StaffSummary>>;
  /** GET /api/staff/:id. Throws 404 when unknown. */
  getStaff(input: { id: number }): Promise<StaffSummary>;
}

export type StaffUseCaseDeps = {
  staffRepository: StaffRepository;
  passwordHasher: PasswordHasher;
  transaction: Transaction;
  clock: () => Date;
};

export function makeStaffUseCases({ staffRepository, passwordHasher, transaction, clock }: StaffUseCaseDeps): StaffUseCases {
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
  };
  return Object.freeze(useCases);
}
