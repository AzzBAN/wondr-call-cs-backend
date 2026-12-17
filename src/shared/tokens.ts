import { createHash, randomBytes } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";

// Our own HS256 tokens (four kinds, each with its own audience) plus opaque CSPRNG staff refresh tokens
// (stored in the DB only as SHA-256 hex digests). Verification pins the algorithm, issuer, audience and
// requires an expiry; claims are validated again with zod before anyone trusts them.

export type IssuedToken = { token: string; expiresAt: Date };
export type IssuedRefreshToken = { token: string; tokenHash: string; expiresAt: Date };
export type CallRole = "CALLER" | "AGENT";
export type GuestClaims = { callUuid: string; deviceId: string; guestName: string | null; guestPhone: string | null };
/** Bound to one call, one side, one device. `staffId` is set for AGENT only; an agent's deviceId is `staff-<id>`. */
export type CallClaims = { callUuid: string; role: CallRole; deviceId: string; staffId: number | null };

/** A short-lived playback link for one recording, issued to one staff member. `tokenId` is the audit id of the issue. */
export type RecordingClaims = { callUuid: string; staffId: number; tokenId: string };

/** Lowercase 64-char SHA-256 hex digest of an opaque refresh token (matches ck_staff_rt_token_hash). */
export function hashRefreshToken(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export interface TokenService {
  issueStaffToken(staffId: number): Promise<IssuedToken>;
  issueStaffRefreshToken(): IssuedRefreshToken;
  issueGuestToken(claims: GuestClaims): Promise<IssuedToken>;
  issueCallToken(claims: CallClaims): Promise<IssuedToken>;
  issueRecordingToken(claims: RecordingClaims): Promise<IssuedToken>;
  /** null = not a valid token of this kind (bad signature, expired, wrong kind). Never throws for bad input. */
  verifyStaffToken(token: string): Promise<{ staffId: number; expiresAt: Date } | null>;
  verifyGuestToken(token: string): Promise<(GuestClaims & { expiresAt: Date }) | null>;
  verifyCallToken(token: string): Promise<(CallClaims & { expiresAt: Date }) | null>;
  verifyRecordingToken(token: string): Promise<(RecordingClaims & { expiresAt: Date }) | null>;
}

export type TokenServiceConfig = {
  secret: string;
  staffTtlSec: number;
  /** Default 7 days (604800). */
  staffRefreshTtlSec?: number;
  guestTtlSec: number;
  callTtlSec: number;
  /** Default 300. */
  recordingTtlSec?: number;
  clock?: () => Date;
};

const ISSUER = "wondr-cs-backend";
const ALGORITHM = "HS256";
const AUDIENCE = { staff: "cs-staff", guest: "cs-guest", call: "cs-call", recording: "wondr-care/recording" } as const;
// Real tokens are a few hundred bytes; refusing big input early keeps garbage cheap.
const MAX_TOKEN_LENGTH = 4096;
const MIN_SECRET_LENGTH = 32;

const text = (max: number) => z.string().min(1).max(max);
const StaffSub = z.string().regex(/^[1-9]\d{0,14}$/).transform(Number);
const GuestPayload = z.object({
  call: text(26),
  dev: text(64),
  gn: text(100).nullable(),
  gp: text(20).nullable(),
});
const RecordingPayload = z.object({
  call: text(26),
  sid: z.number().int().positive(),
  tid: text(64),
});
const CallPayload = z
  .object({
    call: text(26),
    role: z.enum(["CALLER", "AGENT"]),
    dev: text(64),
    sid: z.number().int().positive().nullable(),
  })
  .refine((c) => (c.role === "AGENT" ? c.sid !== null && c.dev === `staff-${c.sid}` : c.sid === null));

const DEFAULT_STAFF_REFRESH_TTL_SEC = 7 * 86_400;

export function makeTokenService({
  secret,
  staffTtlSec,
  staffRefreshTtlSec = DEFAULT_STAFF_REFRESH_TTL_SEC,
  guestTtlSec,
  callTtlSec,
  recordingTtlSec = 300,
  clock = () => new Date(),
}: TokenServiceConfig): TokenService {
  if (secret.length < MIN_SECRET_LENGTH) throw new Error(`JWT secret must be at least ${MIN_SECRET_LENGTH} characters`);
  const key = new TextEncoder().encode(secret);

  async function issue(audience: string, ttlSec: number, claims: Record<string, unknown>, subject?: string): Promise<IssuedToken> {
    const iat = Math.floor(clock().getTime() / 1000);
    const exp = iat + ttlSec;
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: ALGORITHM })
      .setIssuer(ISSUER)
      .setAudience(audience)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .setJti(crypto.randomUUID());
    if (subject !== undefined) jwt.setSubject(subject);
    return { token: await jwt.sign(key), expiresAt: new Date(exp * 1000) };
  }

  /** The verified payload and its expiry, or null for anything wrong with the token. */
  async function open(token: string, audience: string): Promise<{ payload: Record<string, unknown>; expiresAt: Date } | null> {
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
    try {
      const { payload } = await jwtVerify(token, key, {
        algorithms: [ALGORITHM],
        issuer: ISSUER,
        audience,
        currentDate: clock(),
        requiredClaims: ["exp"],
      });
      return { payload, expiresAt: new Date(payload.exp! * 1000) };
    } catch {
      return null;
    }
  }

  const service: TokenService = {
    issueStaffToken: (staffId) => issue(AUDIENCE.staff, staffTtlSec, {}, String(staffId)),
    issueStaffRefreshToken() {
      const token = randomBytes(32).toString("base64url");
      return {
        token,
        tokenHash: hashRefreshToken(token),
        expiresAt: new Date(clock().getTime() + staffRefreshTtlSec * 1000),
      };
    },
    issueGuestToken: (c) => issue(AUDIENCE.guest, guestTtlSec, { call: c.callUuid, dev: c.deviceId, gn: c.guestName, gp: c.guestPhone }),
    issueCallToken: (c) => issue(AUDIENCE.call, callTtlSec, { call: c.callUuid, role: c.role, dev: c.deviceId, sid: c.staffId }),
    issueRecordingToken: (c) => issue(AUDIENCE.recording, recordingTtlSec, { call: c.callUuid, sid: c.staffId, tid: c.tokenId }),

    async verifyStaffToken(token) {
      const opened = await open(token, AUDIENCE.staff);
      const sub = StaffSub.safeParse(opened?.payload.sub);
      return opened && sub.success ? { staffId: sub.data, expiresAt: opened.expiresAt } : null;
    },

    async verifyGuestToken(token) {
      const opened = await open(token, AUDIENCE.guest);
      const claims = GuestPayload.safeParse(opened?.payload);
      if (!opened || !claims.success) return null;
      const { call, dev, gn, gp } = claims.data;
      return { callUuid: call, deviceId: dev, guestName: gn, guestPhone: gp, expiresAt: opened.expiresAt };
    },

    async verifyCallToken(token) {
      const opened = await open(token, AUDIENCE.call);
      const claims = CallPayload.safeParse(opened?.payload);
      if (!opened || !claims.success) return null;
      const { call, role, dev, sid } = claims.data;
      return { callUuid: call, role, deviceId: dev, staffId: sid, expiresAt: opened.expiresAt };
    },

    async verifyRecordingToken(token) {
      const opened = await open(token, AUDIENCE.recording);
      const claims = RecordingPayload.safeParse(opened?.payload);
      if (!opened || !claims.success) return null;
      const { call, sid, tid } = claims.data;
      return { callUuid: call, staffId: sid, tokenId: tid, expiresAt: opened.expiresAt };
    },
  };
  return Object.freeze(service);
}
