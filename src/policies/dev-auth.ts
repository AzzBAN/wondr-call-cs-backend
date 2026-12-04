import type { RequestHandler } from "express";
import { z } from "zod";
import { unauthorized } from "../shared/app-error";

/**
 * TEMPORARY identity until staff auth (staff module, JWT) and wondr/guest token validation exist.
 * It trusts request headers, so anyone can act as anyone: createApp refuses to start in production.
 *
 *   X-Dev-Staff-Id: 7
 *   X-Dev-Caller: {"type":"AUTHENTICATED","cif":"SIM-CIF-01","fullName":"Nadia Putri","deviceId":"SIM-DEVICE-01"}
 *   X-Dev-Caller: {"type":"GUEST","deviceId":"dev-9","guestName":"Budi","guestPhone":"0812"}
 *
 * Both run before the controller, so a request without identity gets 401 before any 400.
 */
const StaffId = z.coerce.number().int().positive();

const DevCaller = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("AUTHENTICATED"),
    cif: z.string().min(1),
    wondrUserId: z.string().nullable().default(null),
    fullName: z.string().min(1),
    phone: z.string().nullable().default(null),
    deviceId: z.string().min(1),
  }),
  z.object({
    type: z.literal("GUEST"),
    deviceId: z.string().min(1),
    guestName: z.string().min(1),
    guestPhone: z.string().nullable().default(null),
  }),
]);

/** Staff (dashboard) routes: sets req.staffId from X-Dev-Staff-Id. */
export const devStaffAuth: RequestHandler = (req, _res, next) => {
  const parsed = StaffId.safeParse(req.header("x-dev-staff-id"));
  if (!parsed.success) throw unauthorized("Staff login required");
  req.staffId = parsed.data;
  next();
};

/** Caller (wondr app) routes: sets req.caller from X-Dev-Caller. */
export const devCallerAuth: RequestHandler = (req, _res, next) => {
  const raw = req.header("x-dev-caller");
  let json: unknown;
  try {
    json = raw === undefined ? undefined : JSON.parse(raw);
  } catch {
    throw unauthorized("Caller token required");
  }
  const parsed = DevCaller.safeParse(json);
  if (!parsed.success) throw unauthorized("Caller token required");
  req.caller = parsed.data;
  next();
};
