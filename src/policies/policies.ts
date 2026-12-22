import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import type { StaffRole } from "../entities/staff/staff.entity";
import { AppError, forbidden, unauthorized } from "../shared/app-error";
import type { TokenService } from "../shared/tokens";
import type { AuthUseCases } from "../use-cases/auth.use-cases";
import { clientIpKey, makeRateLimiter, rateLimit } from "./rate-limit";

/** Requests allowed per window for each limited route (config.rateLimits). */
export type RateLimitConfig = {
  windowMs: number;
  guestSessionPerDevice: number;
  guestSessionPerIp: number;
  staffLoginPerIp: number;
  /** Defaults to `staffLoginPerIp * 2` when omitted. */
  staffRefreshPerIp?: number;
  ticketLookupPerIp: number;
  /** Defaults to min(10, ticketLookupPerIp) so rotating IPs cannot brute-force one ticket. */
  ticketLookupPerTicket?: number;
  /** Location shares per call and device. Defaults to 30. */
  locationSharePerCall?: number;
};

export type PoliciesDeps = {
  authUseCases: Pick<AuthUseCases, "authenticateStaff" | "authenticateCaller">;
  rateLimits: RateLimitConfig;
  /** What requireRecordingToken verifies playback tokens with. Without it that policy always answers 401. */
  tokens?: Pick<TokenService, "verifyRecordingToken">;
  /** The SFU webhook key (`SFU_WEBHOOK_KEY`). Without `enabled` and a key, requireSfu always refuses. */
  recording?: { enabled: boolean; webhookKey: string };
  clock?: () => Date;
};

/** What routes plug in front of a controller. Each one either calls `next()` or throws an AppError (401, 403, 429). */
export type Policies = {
  /**
   * Bearer staff token of an active account, read from the database on every request. With roles, any other
   * role gets 403. Sets `req.staffId`, `req.staffRole` and `req.staffTokenExpiresAt`.
   */
  requireStaff(...roles: StaffRole[]): RequestHandler;
  /** Wondr, guest or call token (a call token only with role CALLER). Sets `req.caller`. */
  requireCaller: RequestHandler;
  /**
   * Either a caller (as `requireCaller`) or the staff token of an AGENT (other staff roles get 403): for what
   * both sides of a call may ask. Sets `req.caller`, or `req.staffId` and `req.staffRole`.
   */
  requireCallParticipant: RequestHandler;
  /** Wondr token only: guests and call tokens get 403. Sets `req.caller`. */
  requireCustomer: RequestHandler;
  /**
   * The SFU's webhook key in `X-Api-Key`, compared in constant time (POST /internal/sfu/**). 503 when recording is
   * disabled or no key is configured: a missing key never means "open".
   */
  requireSfu: RequestHandler;
  /**
   * Playback token of a recording in `?token=` (an `<audio>` element cannot send a header), issued for the call
   * in the path. Sets `req.recording`. Only these routes read a token from the URL.
   */
  requireRecordingToken: RequestHandler;
  /** Limits for POST /api/auth/staff/login, per client address. */
  limitStaffLogin: RequestHandler[];
  /** Limits for POST /api/auth/staff/refresh, per client address. */
  limitStaffRefresh: RequestHandler[];
  /** Limits for POST /api/auth/staff/logout, per client address. */
  limitStaffLogout: RequestHandler[];
  /** Limits for POST /api/guest/session: per client address, then per device id. */
  limitGuestSession: RequestHandler[];
  /** Limits for POST /api/guest/tickets/lookup: per client address, then per ticket number. */
  limitTicketLookup: RequestHandler[];
  /** Limits for POST /api/calls/:uuid/location, per caller device and call. Goes after `requireCaller`. */
  limitLocationShare: RequestHandler[];
};

const MAX_HEADER_LENGTH = 4200;
const MAX_DEVICE_ID_LENGTH = 64;
const MAX_TICKET_NUMBER_LENGTH = 30;
const MAX_CALL_UUID_LENGTH = 26;

/** The token in `Authorization: Bearer <token>`, or null. Tokens never travel in the URL or the body. */
function bearerToken(req: Request): string | null {
  const header = req.header("authorization");
  if (!header || header.length > MAX_HEADER_LENGTH) return null;
  return /^Bearer +(\S+)$/i.exec(header)?.[1] ?? null;
}

/** One message for every kind of authentication failure, so the answer says nothing about why. */
function deny(res: Response) {
  res.setHeader("WWW-Authenticate", "Bearer");
  return unauthorized("Authentication required");
}

/** Constant-time comparison via equal-length SHA-256 digests. */
function sameSecret(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(provided).digest();
  return timingSafeEqual(a, b);
}

export function makePolicies({ authUseCases, rateLimits, tokens, recording, clock = () => new Date() }: PoliciesDeps): Policies {
  const { windowMs } = rateLimits;
  const byIp = (req: Request) => clientIpKey(req.ip);
  const byDevice = (req: Request) => {
    const deviceId: unknown = req.body?.deviceId;
    if (typeof deviceId !== "string") return null;
    const trimmed = deviceId.trim();
    return trimmed.length > 0 && trimmed.length <= MAX_DEVICE_ID_LENGTH ? trimmed : null;
  };
  const byTicketNumber = (req: Request) => {
    const ticketNumber: unknown = req.body?.ticketNumber;
    if (typeof ticketNumber !== "string") return null;
    const normalized = ticketNumber.trim().toUpperCase();
    return normalized.length > 0 && normalized.length <= MAX_TICKET_NUMBER_LENGTH ? normalized : null;
  };
  // The device is part of the key, so nobody can use up another caller's limit. Trimmed like CallUuidParams,
  // so padding the uuid does not open a new window.
  const byCallAndDevice = (req: Request) => {
    const uuid = String(req.params.uuid ?? "").trim();
    if (!req.caller || uuid.length === 0 || uuid.length > MAX_CALL_UUID_LENGTH) return null;
    return `${req.caller.deviceId}:${uuid}`;
  };
  const perTicket = rateLimits.ticketLookupPerTicket ?? Math.min(10, rateLimits.ticketLookupPerIp);
  const perStaffRefresh = rateLimits.staffRefreshPerIp ?? rateLimits.staffLoginPerIp * 2;

  const callerPolicy = (customerOnly: boolean): RequestHandler => async (req, res, next) => {
    const token = bearerToken(req);
    const caller = token === null ? null : await authUseCases.authenticateCaller({ token });
    if (caller === null) throw deny(res);
    if (customerOnly && caller.type !== "AUTHENTICATED") throw forbidden("Only a logged-in customer can do this");
    req.caller = caller;
    next();
  };

  return Object.freeze({
    requireStaff(...roles) {
      return async (req, res, next) => {
        const token = bearerToken(req);
        const authenticated = token === null ? null : await authUseCases.authenticateStaff({ token });
        if (authenticated === null) throw deny(res);
        const { staff, expiresAt } = authenticated;
        if (roles.length > 0 && !roles.includes(staff.role)) throw forbidden("Your role is not allowed to do this");
        req.staffId = staff.id;
        req.staffRole = staff.role;
        req.staffTokenExpiresAt = expiresAt;
        next();
      };
    },
    requireCaller: callerPolicy(false),
    requireCallParticipant: async (req, res, next) => {
      const token = bearerToken(req);
      if (token === null) throw deny(res);
      // A staff token never verifies as a caller token (different audience), so asking staff first is safe.
      const authenticated = await authUseCases.authenticateStaff({ token });
      if (authenticated !== null) {
        if (authenticated.staff.role !== "AGENT") throw forbidden("Your role is not allowed to do this");
        req.staffId = authenticated.staff.id;
        req.staffRole = authenticated.staff.role;
        req.staffTokenExpiresAt = authenticated.expiresAt;
        return next();
      }
      const caller = await authUseCases.authenticateCaller({ token });
      if (caller === null) throw deny(res);
      req.caller = caller;
      next();
    },
    requireCustomer: callerPolicy(true),
    requireSfu(req, _res, next) {
      if (!recording?.enabled || recording.webhookKey.length === 0) throw new AppError("SERVICE_UNAVAILABLE", "Call recording is disabled");
      if (!sameSecret(recording.webhookKey, req.header("x-api-key"))) throw unauthorized("Invalid or missing X-Api-Key");
      next();
    },
    async requireRecordingToken(req, res, next) {
      const token: unknown = req.query.token;
      const claims = typeof token === "string" && tokens ? await tokens.verifyRecordingToken(token) : null;
      // The token is for one call: it never opens another one's audio.
      if (claims === null || claims.callUuid !== req.params.uuid) throw deny(res);
      req.recording = { callUuid: claims.callUuid, staffId: claims.staffId, tokenId: claims.tokenId };
      next();
    },
    limitStaffLogin: [rateLimit(makeRateLimiter({ limit: rateLimits.staffLoginPerIp, windowMs, clock }), byIp)],
    limitStaffRefresh: [rateLimit(makeRateLimiter({ limit: perStaffRefresh, windowMs, clock }), byIp)],
    limitStaffLogout: [rateLimit(makeRateLimiter({ limit: perStaffRefresh, windowMs, clock }), byIp)],
    limitGuestSession: [
      rateLimit(makeRateLimiter({ limit: rateLimits.guestSessionPerIp, windowMs, clock }), byIp),
      rateLimit(makeRateLimiter({ limit: rateLimits.guestSessionPerDevice, windowMs, clock }), byDevice),
    ],
    limitTicketLookup: [
      rateLimit(makeRateLimiter({ limit: rateLimits.ticketLookupPerIp, windowMs, clock }), byIp),
      rateLimit(makeRateLimiter({ limit: perTicket, windowMs, clock }), byTicketNumber),
    ],
    limitLocationShare: [rateLimit(makeRateLimiter({ limit: rateLimits.locationSharePerCall ?? 30, windowMs, clock }), byCallAndDevice)],
  });
}
