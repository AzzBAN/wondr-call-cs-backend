import z from "zod";
import {
  MANUAL_AGENT_AVAILABILITIES,
  STAFF_ROLES,
  type AgentAvailability,
  type StaffRole,
  type StaffSummary,
} from "../entities/staff/staff.entity";

// HTTP shapes only: request schemas (zod) and response mappers. Use-case inputs live in use-cases/staff.use-cases.ts.
// Limits match the Staff entity (entities/staff/staff.entity.ts) and STAFF_USER/AGENT columns.

// ---- Requests

export const ListStaffQuery = z.object({
  q: z.string().trim().max(150).optional(),
  role: z.enum(STAFF_ROLES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListStaffQuery = z.infer<typeof ListStaffQuery>;

/** Route params are strings ("/api/staff/7"), so the id is coerced. */
export const StaffIdParams = z.object({
  id: z.coerce.number().int().positive(),
});
export type StaffIdParams = z.infer<typeof StaffIdParams>;

/**
 * POST /api/staff. Email is trimmed and lowercased (ck_staff_user_email). The password is hashed with BCrypt,
 * which reads at most 72 bytes. `employeeCode` is required for AGENT and must be absent for ADMIN (the entity
 * enforces this: 409 INVALID_STAFF_INPUT). Unknown keys (e.g. `id`, `isActive`) are stripped.
 */
export const CreateStaffBody = z.object({
  fullName: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().pipe(z.email().max(150)),
  password: z.string().min(8).max(72),
  role: z.enum(STAFF_ROLES),
  employeeCode: z.string().trim().min(1).max(20).optional(),
});
export type CreateStaffBody = z.infer<typeof CreateStaffBody>;

export const UpdateStaffBody = z
  .object({
    fullName: z.string().trim().min(1).max(100).optional(),
    email: z.string().trim().toLowerCase().pipe(z.email().max(150)).optional(),
    password: z.string().min(8).max(72).optional(),
    employeeCode: z.string().trim().min(1).max(20).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: "At least one field must be provided",
  });
export type UpdateStaffBody = z.infer<typeof UpdateStaffBody>;

/** POST /api/staff/:id/force-offline. Taking an agent off an ONGOING call needs `endActiveCall` (the call then FAILS). */
export const ForceOfflineBody = z.object({
  endActiveCall: z.boolean().default(false),
});
export type ForceOfflineBody = z.infer<typeof ForceOfflineBody>;

export const SetAvailabilityBody = z.object({
  availability: z.enum(MANUAL_AGENT_AVAILABILITIES),
});
export type SetAvailabilityBody = z.infer<typeof SetAvailabilityBody>;

// ---- Responses

/** Never includes the password hash. */
export type StaffResponse = {
  id: number;
  fullName: string;
  email: string;
  role: StaffRole;
  isActive: boolean;
  lastLoginAt: Date | null;
  agent: { employeeCode: string; availability: AgentAvailability; statusChangedAt: Date } | null;
};

export function toStaffResponse(s: StaffSummary): StaffResponse {
  return {
    id: s.id,
    fullName: s.fullName,
    email: s.email,
    role: s.role,
    isActive: s.isActive,
    lastLoginAt: s.lastLoginAt,
    agent: s.agent && { employeeCode: s.agent.employeeCode, availability: s.agent.availability, statusChangedAt: s.agent.statusChangedAt },
  };
}
