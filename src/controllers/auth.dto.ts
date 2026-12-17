import z from "zod";
import type { GuestSession, StaffLogoutResult, StaffSession } from "../use-cases/auth.use-cases";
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

/** POST /api/auth/staff/refresh: rotates an active opaque refresh token into a new access + refresh pair. */
export const RefreshStaffBody = z.object({
  refreshToken: z.string().trim().min(1).max(256),
});
export type RefreshStaffBody = z.infer<typeof RefreshStaffBody>;

/** POST /api/auth/staff/logout: revokes an opaque refresh token. */
export const LogoutStaffBody = z.object({
  refreshToken: z.string().trim().min(1).max(256),
});
export type LogoutStaffBody = z.infer<typeof LogoutStaffBody>;

/** Absent, null and blank all mean "not given". */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => value || null);

/**
 * POST /api/guest/session. The app has one button per call reason and no form, so only the device is required.
 * Limits are the CALL_SESSION column limits. Unverified input (spec §17). Unknown keys, such as `callReason`
 * (it belongs to POST /api/calls), are stripped.
 */
export const GuestSessionBody = z.object({
  deviceId: z.string().trim().min(1).max(64),
  guestName: optionalText(100),
  guestPhone: optionalText(20),
});
export type GuestSessionBody = z.infer<typeof GuestSessionBody>;

// ---- Responses

/** `token` goes in `Authorization: Bearer <token>`; `refreshToken` goes to `/api/auth/staff/refresh` and `/logout`. */
export type StaffSessionResponse = {
  token: string;
  tokenType: "Bearer";
  expiresAt: Date;
  refreshToken: string;
  refreshExpiresAt: Date;
  staff: StaffResponse;
};

export function toStaffSessionResponse(s: StaffSession): StaffSessionResponse {
  return {
    token: s.token,
    tokenType: "Bearer",
    expiresAt: s.expiresAt,
    refreshToken: s.refreshToken,
    refreshExpiresAt: s.refreshExpiresAt,
    staff: toStaffResponse(s.staff),
  };
}

export type StaffLogoutResponse = { revoked: true };

export function toStaffLogoutResponse(r: StaffLogoutResult): StaffLogoutResponse {
  return { revoked: r.revoked };
}

/** `callUuid` is the id of the one call this token may start. */
export type GuestSessionResponse = { token: string; tokenType: "Bearer"; expiresAt: Date; callUuid: string };

export function toGuestSessionResponse(s: GuestSession): GuestSessionResponse {
  return { token: s.token, tokenType: "Bearer", expiresAt: s.expiresAt, callUuid: s.callUuid };
}
