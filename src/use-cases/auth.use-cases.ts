import { CallUuid } from "../entities/call/call-session.entity";
import { toStaffSummary, type StaffSummary } from "../entities/staff/staff.entity";
import type { WondrTokenVerifier } from "../gateways/wondr-auth/wondr-token-verifier";
import type { StaffRefreshTokenRepository } from "../repositories/staff-refresh-tokens.repo";
import type { StaffRepository } from "../repositories/staff.repo";
import type { Transaction } from "../repositories/types";
import { AppError, unauthorized } from "../shared/app-error";
import type { PasswordHasher, PasswordVerifier } from "../shared/password";
import { hashRefreshToken, type IssuedRefreshToken, type IssuedToken, type TokenService } from "../shared/tokens";
import type { CallerIdentity } from "./call.use-cases";

// =============================================================================
// Types
// =============================================================================

export type StaffLoginInput = { email: string; password: string };

export type RefreshStaffInput = { refreshToken: string };

export type LogoutStaffInput = { refreshToken: string };

/** A signed-in staff member: the short-lived access token (`Authorization: Bearer`), rotating refresh token, and profile. */
export type StaffSession = IssuedToken & {
  refreshToken: string;
  refreshExpiresAt: Date;
  staff: StaffSummary;
};

export type StaffLogoutResult = { revoked: true };

export type AuthenticatedStaff = { staff: StaffSummary; expiresAt: Date };

export type GuestSessionInput = { deviceId: string; guestName: string | null; guestPhone: string | null };

/** `callUuid` is the id the guest's one call will get (decision 1). */
export type GuestSession = IssuedToken & { callUuid: string };

export interface AuthUseCases {
  /**
   * POST /api/auth/staff/login. An unknown email, a wrong password and an inactive account all throw the
   * same 401 after the same work (one BCrypt check), so neither the answer nor the time says which accounts exist.
   */
  loginStaff(input: StaffLoginInput): Promise<StaffSession>;
  /**
   * POST /api/auth/staff/refresh. Rotates a valid, unrevoked, unexpired refresh token into a new access + refresh
   * token pair. Reusing an already-revoked refresh token revokes every active refresh token for that staff member.
   */
  refreshStaff(input: RefreshStaffInput): Promise<StaffSession>;
  /** POST /api/auth/staff/logout. Idempotently revokes the given refresh token. */
  logoutStaff(input: LogoutStaffInput): Promise<StaffLogoutResult>;
  /** The active staff member behind a staff token and when that token expires (long-lived streams must end then), or null (bad/expired token, unknown or deactivated account). Role and `is_active` come from the database on every call (decision 3). */
  authenticateStaff(input: { token: string }): Promise<AuthenticatedStaff | null>;
  /**
   * Who is calling, from a Wondr, guest or call token; null when it is none of them. A call token of an
   * AGENT is not a caller. Throws SERVICE_UNAVAILABLE when Wondr's keys cannot be fetched.
   */
  authenticateCaller(input: { token: string }): Promise<CallerIdentity | null>;
  /**
   * Housekeeping for `STAFF_REFRESH_TOKEN`: deletes rotated, logged-out, revoked and expired rows once they are
   * older than the grace window (the time a replayed rotated token is still caught as theft). Active tokens are
   * never touched. Works through `batchSize` rows per transaction and returns the total deleted.
   */
  purgeStaleRefreshTokens(options?: { batchSize?: number }): Promise<number>;
  /** POST /api/guest/session: a 15-minute token for exactly one call, carrying the uuid that call will get. */
  startGuestSession(input: GuestSessionInput): Promise<GuestSession>;
}

export type AuthUseCaseDeps = {
  staffRepository: Pick<StaffRepository, "findByEmail" | "findById" | "findSummaryById" | "save">;
  staffRefreshTokenRepository: StaffRefreshTokenRepository;
  passwordHasher: PasswordHasher & PasswordVerifier;
  tokens: TokenService;
  wondrTokenVerifier: WondrTokenVerifier;
  transaction: Transaction;
  clock: () => Date;
  /** How long a revoked or expired refresh token row is kept before it can be purged. Default 1 day. */
  refreshTokenPurgeGraceMs?: number;
};

const MAX_LOGIN_RECORD_ATTEMPTS = 3;
const DEFAULT_REFRESH_PURGE_GRACE_MS = 86_400_000;
const DEFAULT_REFRESH_PURGE_BATCH = 500;
/** A sweep never deletes more than this many batches, so one run cannot hold the database for long. */
const MAX_REFRESH_PURGE_BATCHES = 20;
const INVALID_LOGIN = "Invalid email or password";
const INVALID_REFRESH_TOKEN = "Invalid or expired refresh token";

export function makeAuthUseCases({
  staffRepository,
  staffRefreshTokenRepository,
  passwordHasher,
  tokens,
  wondrTokenVerifier,
  transaction,
  clock,
  refreshTokenPurgeGraceMs = DEFAULT_REFRESH_PURGE_GRACE_MS,
}: AuthUseCaseDeps): AuthUseCases {
  /** Sets `last_login_at` and persists the newly minted refresh token hash. Retried on an agent availability conflict. */
  async function recordLogin(staffId: number): Promise<{ staff: StaffSummary; refresh: IssuedRefreshToken }> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await transaction(async (tx) => {
          const staff = await staffRepository.findById(tx, staffId);
          // Deactivated between the password check and now.
          if (!staff || !staff.snapshot().isActive) throw unauthorized(INVALID_LOGIN);
          const now = clock();
          staff.recordLogin(now);
          await staffRepository.save(tx, staff);
          const refresh = tokens.issueStaffRefreshToken();
          await staffRefreshTokenRepository.create(tx, {
            staffId,
            tokenHash: refresh.tokenHash,
            expiresAt: refresh.expiresAt,
            createdAt: now,
          });
          return { staff: toStaffSummary(staff), refresh };
        });
      } catch (err) {
        const conflict = err instanceof AppError && err.code === "CONFLICT";
        if (!conflict || attempt >= MAX_LOGIN_RECORD_ATTEMPTS) throw err;
      }
    }
  }

  const useCases: AuthUseCases = {
    async loginStaff({ email, password }) {
      const found = await transaction(async (tx) => (await staffRepository.findByEmail(tx, email.trim().toLowerCase()))?.snapshot() ?? null);

      // BCrypt is slow: it runs outside any transaction. A missing account is checked against an empty hash,
      // which costs the same as a real check (shared/password.ts).
      const matches = await passwordHasher.verify(password, found?.passwordHash ?? "");
      if (!found || !matches || !found.isActive) throw unauthorized(INVALID_LOGIN);

      const { staff, refresh } = await recordLogin(found.id!);
      const issued = await tokens.issueStaffToken(staff.id);
      return {
        ...issued,
        refreshToken: refresh.token,
        refreshExpiresAt: refresh.expiresAt,
        staff,
      };
    },

    async refreshStaff({ refreshToken }) {
      const oldTokenHash = hashRefreshToken(refreshToken.trim());
      const nextRefresh = tokens.issueStaffRefreshToken();

      // Return null instead of throwing inside the transaction when revoking on theft/deactivation,
      // so withTransaction commits the revocation before we answer 401.
      const staff = await transaction(async (tx) => {
        const now = clock();
        const current = await staffRefreshTokenRepository.findByHashForUpdate(tx, oldTokenHash);
        if (!current) return null;

        if (current.revokedAt !== null) {
          await staffRefreshTokenRepository.revokeAllForStaff(tx, { staffId: current.staffId, revokedAt: now });
          return null;
        }

        if (current.expiresAt.getTime() <= now.getTime()) return null;

        const account = await staffRepository.findById(tx, current.staffId);
        if (!account || !account.snapshot().isActive) {
          await staffRefreshTokenRepository.revokeAllForStaff(tx, { staffId: current.staffId, revokedAt: now });
          return null;
        }

        const newId = await staffRefreshTokenRepository.create(tx, {
          staffId: current.staffId,
          tokenHash: nextRefresh.tokenHash,
          expiresAt: nextRefresh.expiresAt,
          createdAt: now,
        });
        const rotated = await staffRefreshTokenRepository.markRotated(tx, {
          id: current.id,
          replacedBy: newId,
          revokedAt: now,
        });
        if (!rotated) throw unauthorized(INVALID_REFRESH_TOKEN);

        return toStaffSummary(account);
      });

      if (!staff) throw unauthorized(INVALID_REFRESH_TOKEN);

      const issued = await tokens.issueStaffToken(staff.id);
      return {
        ...issued,
        refreshToken: nextRefresh.token,
        refreshExpiresAt: nextRefresh.expiresAt,
        staff,
      };
    },

    async logoutStaff({ refreshToken }) {
      const tokenHash = hashRefreshToken(refreshToken.trim());
      await transaction(async (tx) => {
        await staffRefreshTokenRepository.revokeByHash(tx, { tokenHash, revokedAt: clock() });
      });
      return { revoked: true };
    },

    async purgeStaleRefreshTokens({ batchSize = DEFAULT_REFRESH_PURGE_BATCH } = {}) {
      let total = 0;
      for (let batch = 0; batch < MAX_REFRESH_PURGE_BATCHES; batch++) {
        const before = new Date(clock().getTime() - refreshTokenPurgeGraceMs);
        const deleted = await transaction((tx) => staffRefreshTokenRepository.purgeStale(tx, { before, limit: batchSize }));
        total += deleted;
        if (deleted < batchSize) break;
      }
      return total;
    },

    async authenticateStaff({ token }) {
      const verified = await tokens.verifyStaffToken(token);
      if (!verified) return null;
      const staff = await staffRepository.findSummaryById(verified.staffId);
      return staff?.isActive ? { staff, expiresAt: verified.expiresAt } : null;
    },

    async authenticateCaller({ token }) {
      switch (peekAlgorithm(token)) {
        // Our own tokens. The two kinds have different audiences, so at most one of them verifies.
        case "HS256": {
          const guest = await tokens.verifyGuestToken(token);
          if (guest) {
            return { type: "GUEST", callUuid: guest.callUuid, deviceId: guest.deviceId, guestName: guest.guestName, guestPhone: guest.guestPhone };
          }
          const call = await tokens.verifyCallToken(token);
          // The agent's call token is for signaling only; it never acts as a caller.
          if (call && call.role === "CALLER") return { type: "CALL_TOKEN", callUuid: call.callUuid, deviceId: call.deviceId };
          return null;
        }
        case "RS256": {
          const customer = await wondrTokenVerifier.verify(token);
          if (!customer) return null;
          const { expiresAt: _expiresAt, ...identity } = customer;
          return { type: "AUTHENTICATED", ...identity };
        }
        default:
          return null;
      }
    },

    async startGuestSession({ deviceId, guestName, guestPhone }) {
      const callUuid = CallUuid.generate(clock()).value;
      const issued = await tokens.issueGuestToken({ callUuid, deviceId, guestName, guestPhone });
      return { ...issued, callUuid };
    },
  };
  return Object.freeze(useCases);
}

/** The `alg` in the token's header, without verifying anything: it only picks which verifier to ask. */
function peekAlgorithm(token: string): string | null {
  const [header] = token.split(".", 1);
  if (!header) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    const alg = typeof parsed === "object" && parsed !== null && "alg" in parsed ? parsed.alg : null;
    return typeof alg === "string" ? alg : null;
  } catch {
    return null;
  }
}
