import { CallUuid } from "../entities/call/call-session.entity";
import { toStaffSummary, type StaffSummary } from "../entities/staff/staff.entity";
import type { WondrTokenVerifier } from "../gateways/wondr-auth/wondr-token-verifier";
import type { StaffRepository } from "../repositories/staff.repo";
import type { Transaction } from "../repositories/types";
import { AppError, unauthorized } from "../shared/app-error";
import type { PasswordHasher, PasswordVerifier } from "../shared/password";
import type { IssuedToken, TokenService } from "../shared/tokens";
import type { CallerIdentity } from "./call.use-cases";

// =============================================================================
// Types
// =============================================================================

export type StaffLoginInput = { email: string; password: string };

/** A signed-in staff member: the token to send as `Authorization: Bearer`, and who they are. */
export type StaffSession = IssuedToken & { staff: StaffSummary };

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
  /** The active staff member behind a staff token and when that token expires (long-lived streams must end then), or null (bad/expired token, unknown or deactivated account). Role and `is_active` come from the database on every call (decision 3). */
  authenticateStaff(input: { token: string }): Promise<AuthenticatedStaff | null>;
  /**
   * Who is calling, from a Wondr, guest or call token; null when it is none of them. A call token of an
   * AGENT is not a caller. Throws SERVICE_UNAVAILABLE when Wondr's keys cannot be fetched.
   */
  authenticateCaller(input: { token: string }): Promise<CallerIdentity | null>;
  /** POST /api/guest/session: a 15-minute token for exactly one call, carrying the uuid that call will get. */
  startGuestSession(input: GuestSessionInput): Promise<GuestSession>;
}

export type AuthUseCaseDeps = {
  staffRepository: Pick<StaffRepository, "findByEmail" | "findById" | "findSummaryById" | "save">;
  passwordHasher: PasswordHasher & PasswordVerifier;
  tokens: TokenService;
  wondrTokenVerifier: WondrTokenVerifier;
  transaction: Transaction;
  clock: () => Date;
};

const MAX_LOGIN_RECORD_ATTEMPTS = 3;
const INVALID_LOGIN = "Invalid email or password";

export function makeAuthUseCases({ staffRepository, passwordHasher, tokens, wondrTokenVerifier, transaction, clock }: AuthUseCaseDeps): AuthUseCases {
  /** Sets `last_login_at`. Retried on a version conflict (dispatch may change an agent's state meanwhile). */
  async function recordLogin(staffId: number): Promise<StaffSummary> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await transaction(async (tx) => {
          const staff = await staffRepository.findById(tx, staffId);
          // Deactivated between the password check and now.
          if (!staff || !staff.snapshot().isActive) throw unauthorized(INVALID_LOGIN);
          staff.recordLogin(clock());
          await staffRepository.save(tx, staff);
          return toStaffSummary(staff);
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

      const staff = await recordLogin(found.id!);
      const issued = await tokens.issueStaffToken(staff.id);
      return { ...issued, staff };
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
