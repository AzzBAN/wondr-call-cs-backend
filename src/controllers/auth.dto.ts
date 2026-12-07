import z from "zod";
import type { GuestSession, StaffSession } from "../use-cases/auth.use-cases";
import { toStaffResponse, type StaffResponse } from "./staff.dto";

// HTTP shapes only: request schemas (zod) and response mappers. Use-case inputs live in use-cases/auth.use-cases.ts.

// ---- Requests

/**
 * POST /api/auth/staff/login. The email is only normalised, not format-checked: whatever address an account
 * was created with must be able to log in, and a format error must not tell anyone more than "wrong".
 * The password limit is the one BCrypt reads (72 bytes), same as when the account is created.
 */
export const StaffLoginBody = z.object({
  email: z.string().trim().toLowerCase().min(1).max(150),
  password: z.string().min(1).max(72),
});
export type StaffLoginBody = z.infer<typeof StaffLoginBody>;

/**
 * POST /api/guest/session. Limits are the CALL_SESSION column limits. Unverified input (spec §17).
 * Unknown keys, such as the `callReason` the app sends with the same form, are stripped.
 */
export const GuestSessionBody = z.object({
  deviceId: z.string().trim().min(1).max(64),
  guestName: z.string().trim().min(1).max(100),
  guestPhone: z
    .string()
    .trim()
    .max(20)
    .nullish()
    .transform((phone) => phone || null),
});
export type GuestSessionBody = z.infer<typeof GuestSessionBody>;

// ---- Responses

/** `token` goes in `Authorization: Bearer <token>`. */
export type StaffSessionResponse = { token: string; tokenType: "Bearer"; expiresAt: Date; staff: StaffResponse };

export function toStaffSessionResponse(s: StaffSession): StaffSessionResponse {
  return { token: s.token, tokenType: "Bearer", expiresAt: s.expiresAt, staff: toStaffResponse(s.staff) };
}

/** `callUuid` is the id of the one call this token may start. */
export type GuestSessionResponse = { token: string; tokenType: "Bearer"; expiresAt: Date; callUuid: string };

export function toGuestSessionResponse(s: GuestSession): GuestSessionResponse {
  return { token: s.token, tokenType: "Bearer", expiresAt: s.expiresAt, callUuid: s.callUuid };
}
