import { Staff, type StaffRole } from "../../src/entities/staff/staff.entity";
import type { WondrCustomer, WondrTokenVerifier } from "../../src/gateways/wondr-auth/wondr-token-verifier";
import type { Tx } from "../../src/repositories/types";
import { conflict } from "../../src/shared/app-error";
import type { PasswordHasher, PasswordVerifier } from "../../src/shared/password";
import { makeTokenService, type TokenService } from "../../src/shared/tokens";
import { makeAuthUseCases, type AuthUseCaseDeps } from "../../src/use-cases/auth.use-cases";
import type { CustomerIdentity } from "../../src/use-cases/call.use-cases";
import { makePolicies, type Policies, type RateLimitConfig } from "../../src/policies/policies";
import { FakeStaffRefreshTokenRepository } from "../fakes/staff-refresh-token-repository.fake";

export const T0 = new Date("2026-12-07T08:00:00Z");
export const TEST_SECRET = "test-secret-test-secret-test-secret-123";
export const SFU_WEBHOOK_KEY = "sfu-webhook-key-0123456789";
export const fakeTx = {} as Tx;

/** Fast stand-in for BCrypt that records every verification. */
export class FakeHasher implements PasswordHasher, PasswordVerifier {
  verified: { plain: string; hash: string }[] = [];
  async hash(plain: string) {
    return `hash(${plain})`;
  }
  async verify(plain: string, hash: string) {
    this.verified.push({ plain, hash });
    return hash === `hash(${plain})`;
  }
}

export type Account = { id: number; email: string; password: string; role?: StaffRole; active?: boolean; hash?: string };

/** The part of the staff repository the auth use cases use, in memory, over the real Staff entity. */
export class FakeStaffRepo {
  rows = new Map<number, Staff>();
  saves = 0;
  conflicts = 0; // saves that fail with a version conflict before one succeeds
  add({ id, email, password, role = "ADMIN", active = true, hash }: Account) {
    this.rows.set(
      id,
      Staff.restore({
        id,
        fullName: `Staff ${id}`,
        email,
        passwordHash: hash ?? `hash(${password})`,
        role,
        isActive: active,
        lastLoginAt: null,
        createdAt: T0,
        updatedAt: T0,
        agent: role === "AGENT" ? { employeeCode: `E${id}`, availability: "OFFLINE", statusChangedAt: T0, createdAt: T0 } : null,
      }),
    );
  }
  async findByEmail(_tx: Tx, email: string) {
    const s = [...this.rows.values()].find((r) => r.email === email);
    return s ? Staff.restore(s.snapshot()) : null;
  }
  async findById(_tx: Tx, id: number) {
    const s = this.rows.get(id);
    return s ? Staff.restore(s.snapshot()) : null;
  }
  async findSummaryById(id: number) {
    const s = this.rows.get(id)?.snapshot();
    return s
      ? {
          id: s.id!,
          fullName: s.fullName,
          email: s.email,
          role: s.role,
          isActive: s.isActive,
          lastLoginAt: s.lastLoginAt,
          agent: s.agent && { employeeCode: s.agent.employeeCode!, availability: s.agent.availability, statusChangedAt: s.agent.statusChangedAt },
        }
      : null;
  }
  async save(_tx: Tx, staff: Staff) {
    if (this.conflicts > 0) {
      this.conflicts--;
      throw conflict("Agent availability was changed by another request");
    }
    this.saves++;
    this.rows.set(staff.id!, Staff.restore(staff.snapshot()));
  }
}

/** A Wondr verifier that knows the tokens tests hand out (an RS256-looking header, nothing else real). */
export class FakeWondr implements WondrTokenVerifier {
  seen: string[] = [];
  error: Error | null = null;
  private known = new Map<string, WondrCustomer>();
  /** A token that "verifies" as this customer. */
  tokenFor(identity: CustomerIdentity): string {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const token = `${b64({ alg: "RS256", kid: "k" })}.${b64({ n: this.known.size })}.sig`;
    const { type: _type, wondrUserId, ...customer } = identity;
    this.known.set(token, { ...customer, wondrUserId: wondrUserId ?? "wondr-user", expiresAt: new Date(T0.getTime() + 900_000) });
    return token;
  }
  async verify(token: string) {
    this.seen.push(token);
    if (this.error) throw this.error;
    return this.known.get(token) ?? null;
  }
}

export const TEST_RATE_LIMITS: RateLimitConfig = { windowMs: 900_000, guestSessionPerDevice: 3, guestSessionPerIp: 5, staffLoginPerIp: 4, ticketLookupPerIp: 5, ticketLookupPerTicket: 3 };

/** Real tokens, real auth use cases and real policies over in-memory fakes. */
export function makeAuthKit(rateLimits: RateLimitConfig = TEST_RATE_LIMITS) {
  const staffRepository = new FakeStaffRepo();
  const staffRefreshTokenRepository = new FakeStaffRefreshTokenRepository();
  const passwordHasher = new FakeHasher();
  const wondr = new FakeWondr();
  const clock = { now: T0 };
  const tokens: TokenService = makeTokenService({
    secret: TEST_SECRET,
    staffTtlSec: 900,
    staffRefreshTtlSec: 7 * 86_400,
    guestTtlSec: 900,
    callTtlSec: 1800,
    clock: () => clock.now,
  });
  const deps: AuthUseCaseDeps = {
    staffRepository: staffRepository as unknown as AuthUseCaseDeps["staffRepository"],
    staffRefreshTokenRepository,
    passwordHasher,
    tokens,
    wondrTokenVerifier: wondr,
    transaction: (fn) => fn(fakeTx),
    clock: () => clock.now,
  };
  const authUseCases = makeAuthUseCases(deps);
  const policies: Policies = makePolicies({ authUseCases, rateLimits, tokens, recording: { enabled: true, webhookKey: SFU_WEBHOOK_KEY }, clock: () => clock.now });

  let nextId = 1;
  return {
    clock,
    staffRepository,
    staffRefreshTokenRepository,
    passwordHasher,
    wondr,
    tokens,
    authUseCases,
    policies,
    /** Adds an account and returns its id with a valid staff token. */
    async addStaff(role: StaffRole, o: { active?: boolean; password?: string } = {}) {
      const id = nextId++;
      staffRepository.add({ id, email: `${role.toLowerCase()}${id}@bni.co.id`, password: o.password ?? "s3cret-pass", role, active: o.active });
      return { id, email: `${role.toLowerCase()}${id}@bni.co.id`, token: (await tokens.issueStaffToken(id)).token };
    },
  };
}
