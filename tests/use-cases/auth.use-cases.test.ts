import { describe, expect, test } from "bun:test";
import { Staff } from "../../src/entities/staff/staff.entity";
import { FakeStaffRefreshTokenRepository } from "../fakes/staff-refresh-token-repository.fake";
import { FakeHasher, FakeStaffRepo, type Account } from "../policies/auth-fakes";
import type { WondrCustomer, WondrTokenVerifier } from "../../src/gateways/wondr-auth/wondr-token-verifier";
import type { Tx } from "../../src/repositories/types";
import { hashRefreshToken, makeTokenService } from "../../src/shared/tokens";
import { makeAuthUseCases, type AuthUseCaseDeps } from "../../src/use-cases/auth.use-cases";

const T0 = new Date("2026-12-07T08:00:00Z");
const fakeTx = {} as Tx;
const SECRET = "test-secret-test-secret-test-secret-123";

function setup(accounts: Account[] = []) {
  const staffRepository = new FakeStaffRepo();
  for (const a of accounts) staffRepository.add(a);
  const staffRefreshTokenRepository = new FakeStaffRefreshTokenRepository();
  const passwordHasher = new FakeHasher();
  let now = T0;
  const tokens = makeTokenService({
    secret: SECRET,
    staffTtlSec: 3600,
    staffRefreshTtlSec: 7 * 86_400,
    guestTtlSec: 900,
    callTtlSec: 1800,
    clock: () => now,
  });
  const wondr = { result: null as WondrCustomer | null, error: null as Error | null, seen: [] as string[] };
  const wondrTokenVerifier: WondrTokenVerifier = {
    async verify(token) {
      wondr.seen.push(token);
      if (wondr.error) throw wondr.error;
      return wondr.result;
    },
  };
  const deps: AuthUseCaseDeps = {
    staffRepository: staffRepository as unknown as AuthUseCaseDeps["staffRepository"],
    staffRefreshTokenRepository,
    passwordHasher,
    tokens,
    wondrTokenVerifier,
    transaction: (fn) => fn(fakeTx),
    clock: () => now,
  };
  return {
    auth: makeAuthUseCases(deps),
    staffRepository,
    staffRefreshTokenRepository,
    passwordHasher,
    tokens,
    wondr,
    advance: (ms: number) => void (now = new Date(now.getTime() + ms)),
  };
}

const RINA = { id: 7, email: "rina@bni.co.id", password: "s3cret-pass", role: "AGENT" as const };

describe("loginStaff", () => {
  test("returns a staff access + refresh token pair, stores only SHA-256 hash, and records last_login_at", async () => {
    const { auth, tokens, staffRepository, staffRefreshTokenRepository } = setup([RINA]);
    const session = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });
    expect(session.staff).toMatchObject({ id: 7, role: "AGENT", email: "rina@bni.co.id", lastLoginAt: T0 });
    expect(JSON.stringify(session)).not.toContain("hash(");
    expect(await tokens.verifyStaffToken(session.token)).toEqual({ staffId: 7, expiresAt: session.expiresAt });
    expect(session.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session.refreshExpiresAt).toEqual(new Date(T0.getTime() + 7 * 86_400_000));
    expect(staffRepository.rows.get(7)!.snapshot().lastLoginAt).toEqual(T0);

    expect(staffRefreshTokenRepository.rows.size).toBe(1);
    const stored = staffRefreshTokenRepository.rows.get(1)!;
    expect(stored).toMatchObject({
      staffId: 7,
      tokenHash: hashRefreshToken(session.refreshToken),
      expiresAt: session.refreshExpiresAt,
      revokedAt: null,
      replacedBy: null,
    });
    expect(JSON.stringify([...staffRefreshTokenRepository.rows.values()])).not.toContain(session.refreshToken);
  });

  test("the email is matched case-insensitively and trimmed", async () => {
    const { auth } = setup([RINA]);
    expect((await auth.loginStaff({ email: "  Rina@BNI.co.id ", password: "s3cret-pass" })).staff.id).toBe(7);
  });

  test("unknown email, wrong password and inactive account give the same 401 and the same work", async () => {
    const { auth, passwordHasher, staffRepository } = setup([RINA, { id: 8, email: "off@bni.co.id", password: "pass-1234", active: false }]);
    const attempts = [
      { email: "nobody@bni.co.id", password: "s3cret-pass" },
      { email: "rina@bni.co.id", password: "wrong-pass" },
      { email: "off@bni.co.id", password: "pass-1234" }, // right password, deactivated
    ];
    const failures = [];
    for (const attempt of attempts) {
      const before = passwordHasher.verified.length;
      const err = await auth.loginStaff(attempt).catch((e: unknown) => e);
      failures.push(err);
      expect(passwordHasher.verified.length - before).toBe(1); // exactly one password check each
    }
    for (const err of failures) {
      expect(err).toMatchObject({ code: "UNAUTHORIZED", status: 401, message: "Invalid email or password" });
    }
    expect(staffRepository.saves).toBe(0);
  });

  test("a missing account is checked against an empty hash (costs one BCrypt check, never matches)", async () => {
    const { auth, passwordHasher } = setup();
    await auth.loginStaff({ email: "nobody@bni.co.id", password: "anything-1" }).catch(() => {});
    expect(passwordHasher.verified).toEqual([{ plain: "anything-1", hash: "" }]);
  });

  test("a seed placeholder hash can never log in", async () => {
    const real = await import("../../src/shared/password");
    const { auth } = setup([{ ...RINA, hash: "HASH-SIMULASI-BUKAN-PASSWORD" }]);
    const deps = { passwordHasher: real.bcryptPasswordHasher };
    expect(await deps.passwordHasher.verify("HASH-SIMULASI-BUKAN-PASSWORD", "HASH-SIMULASI-BUKAN-PASSWORD")).toBe(false);
    await expect(auth.loginStaff({ email: "rina@bni.co.id", password: "x" })).rejects.toMatchObject({ status: 401 });
  });

  test("hashing happens outside the transaction", async () => {
    const { passwordHasher, staffRepository, staffRefreshTokenRepository, tokens, wondr } = setup([RINA]);
    let open = 0;
    let verifiedWhileOpen = false;
    const hasher = Object.assign(Object.create(passwordHasher) as FakeHasher, {
      async verify(plain: string, hash: string) {
        verifiedWhileOpen ||= open > 0;
        return passwordHasher.verify(plain, hash);
      },
    });
    const auth = makeAuthUseCases({
      staffRepository: staffRepository as unknown as AuthUseCaseDeps["staffRepository"],
      staffRefreshTokenRepository,
      passwordHasher: hasher,
      tokens,
      wondrTokenVerifier: { verify: async () => wondr.result },
      transaction: async (fn) => {
        open++;
        try {
          return await fn(fakeTx);
        } finally {
          open--;
        }
      },
      clock: () => T0,
    });
    await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });
    expect(verifiedWhileOpen).toBe(false);
  });

  test("a deactivation between the password check and recording the login refuses the login", async () => {
    const { auth, staffRepository, passwordHasher } = setup([RINA]);
    const verify = passwordHasher.verify.bind(passwordHasher);
    passwordHasher.verify = async (p, h) => {
      const ok = await verify(p, h);
      staffRepository.rows.get(7)!.updateProfile({ isActive: false, now: T0 });
      return ok;
    };
    await expect(auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" })).rejects.toMatchObject({ status: 401 });
  });

  test("a version conflict while recording the login is retried, then surfaces", async () => {
    const a = setup([RINA]);
    a.staffRepository.conflicts = 2;
    expect((await a.auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" })).staff.id).toBe(7);
    expect(a.staffRefreshTokenRepository.rows.size).toBe(1);

    const b = setup([RINA]);
    b.staffRepository.conflicts = 3;
    await expect(b.auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" })).rejects.toMatchObject({ status: 409 });
    expect(b.staffRefreshTokenRepository.rows.size).toBe(0);
  });
});

describe("refreshStaff & logoutStaff", () => {
  test("rotates an active refresh token into a new access + refresh pair and links replaced_by", async () => {
    const { auth, tokens, staffRefreshTokenRepository, advance } = setup([RINA]);
    const login = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });

    advance(1800_000); // 30 minutes later
    const rotated = await auth.refreshStaff({ refreshToken: `  ${login.refreshToken}  ` });
    expect(rotated.token).not.toBe(login.token);
    expect(rotated.refreshToken).not.toBe(login.refreshToken);
    expect(await tokens.verifyStaffToken(rotated.token)).toEqual({ staffId: 7, expiresAt: rotated.expiresAt });
    expect(rotated.refreshExpiresAt).toEqual(new Date(T0.getTime() + 1800_000 + 7 * 86_400_000));

    const firstRow = staffRefreshTokenRepository.rows.get(1)!;
    const secondRow = staffRefreshTokenRepository.rows.get(2)!;
    expect(firstRow.revokedAt).toEqual(new Date(T0.getTime() + 1800_000));
    expect(firstRow.replacedBy).toBe(2);
    expect(secondRow.revokedAt).toBeNull();
    expect(secondRow.replacedBy).toBeNull();
    expect(secondRow.tokenHash).toBe(hashRefreshToken(rotated.refreshToken));
  });

  test("reusing a rotated refresh token triggers theft detection: revokes all active tokens for that staff member and commits before throwing 401", async () => {
    const OTHER = { id: 9, email: "other@bni.co.id", password: "pass", role: "ADMIN" as const };
    let commits = 0;
    let rollbacks = 0;
    const base = setup([RINA, OTHER]);
    const auth = makeAuthUseCases({
      staffRepository: base.staffRepository as unknown as AuthUseCaseDeps["staffRepository"],
      staffRefreshTokenRepository: base.staffRefreshTokenRepository,
      passwordHasher: base.passwordHasher,
      tokens: base.tokens,
      wondrTokenVerifier: { verify: async () => null },
      transaction: async (fn) => {
        try {
          const out = await fn(fakeTx);
          commits++;
          return out;
        } catch (err) {
          rollbacks++;
          throw err;
        }
      },
      clock: () => T0,
    });

    const laptopA = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });
    const laptopB = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });
    const otherStaff = await auth.loginStaff({ email: "other@bni.co.id", password: "pass" });

    // Legitimate rotation on Laptop A: laptopA.refreshToken is now revoked + replaced.
    const laptopARotated = await auth.refreshStaff({ refreshToken: laptopA.refreshToken });

    // Attacker (or stolen copy) replays the old laptopA.refreshToken!
    const commitsBefore = commits;
    const rollbacksBefore = rollbacks;
    await expect(auth.refreshStaff({ refreshToken: laptopA.refreshToken })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      status: 401,
      message: "Invalid or expired refresh token",
    });
    expect(commits).toBe(commitsBefore + 1);
    expect(rollbacks).toBe(rollbacksBefore);

    // Every active refresh token of Rina (both laptopARotated and laptopB) is now revoked!
    await expect(auth.refreshStaff({ refreshToken: laptopARotated.refreshToken })).rejects.toMatchObject({ status: 401 });
    await expect(auth.refreshStaff({ refreshToken: laptopB.refreshToken })).rejects.toMatchObject({ status: 401 });

    // Other staff accounts are completely unaffected.
    const otherRotated = await auth.refreshStaff({ refreshToken: otherStaff.refreshToken });
    expect(otherRotated.staff.id).toBe(9);
  });

  test("rejects unknown, expired, and deactivated-account refresh tokens with 401", async () => {
    const { auth, staffRepository, advance } = setup([RINA]);
    await expect(auth.refreshStaff({ refreshToken: "unknown-token" })).rejects.toMatchObject({ status: 401 });

    const expiring = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });
    advance(7 * 86_400_000); // exact expiry boundary
    await expect(auth.refreshStaff({ refreshToken: expiring.refreshToken })).rejects.toMatchObject({ status: 401 });

    const deactivatedSession = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });
    staffRepository.rows.get(7)!.deactivate(T0);
    await expect(auth.refreshStaff({ refreshToken: deactivatedSession.refreshToken })).rejects.toMatchObject({ status: 401 });
  });

  test("logoutStaff revokes the refresh token idempotently", async () => {
    const { auth } = setup([RINA]);
    const session = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });

    expect(await auth.logoutStaff({ refreshToken: session.refreshToken })).toEqual({ revoked: true });
    expect(await auth.logoutStaff({ refreshToken: session.refreshToken })).toEqual({ revoked: true });
    expect(await auth.logoutStaff({ refreshToken: "non-existent-token" })).toEqual({ revoked: true });

    await expect(auth.refreshStaff({ refreshToken: session.refreshToken })).rejects.toMatchObject({ status: 401 });
  });
});

describe("purgeStaleRefreshTokens", () => {
  const DAY = 86_400_000;

  test("deletes rotated rows only after the grace window, so reuse of a fresh rotated token is still detected", async () => {
    const { auth, staffRefreshTokenRepository, advance } = setup([RINA]);
    const login = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });
    await auth.refreshStaff({ refreshToken: login.refreshToken });

    advance(DAY - 1000); // rotated token is just inside the grace window
    expect(await auth.purgeStaleRefreshTokens()).toBe(0);
    expect(staffRefreshTokenRepository.rows.size).toBe(2);
    await expect(auth.refreshStaff({ refreshToken: login.refreshToken })).rejects.toMatchObject({ status: 401 });
    expect(staffRefreshTokenRepository.rows.get(2)!.revokedAt).not.toBeNull(); // theft detection still ran

  });

  test("keeps the active token and removes the rotated one once past the grace window", async () => {
    const { auth, staffRefreshTokenRepository, advance } = setup([RINA]);
    const login = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });
    const rotated = await auth.refreshStaff({ refreshToken: login.refreshToken });

    advance(DAY + 1000);
    expect(await auth.purgeStaleRefreshTokens()).toBe(1);
    expect([...staffRefreshTokenRepository.rows.keys()]).toEqual([2]);
    expect(staffRefreshTokenRepository.rows.get(2)!.replacedBy).toBeNull();

    // The live session still refreshes.
    await expect(auth.refreshStaff({ refreshToken: rotated.refreshToken })).resolves.toBeTruthy();
  });

  test("removes expired rows after the grace window and keeps unexpired ones", async () => {
    const { auth, staffRefreshTokenRepository, advance } = setup([RINA]);
    await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" }); // expires T0 + 7d

    advance(7 * DAY + 1000); // expired, still inside the grace window
    expect(await auth.purgeStaleRefreshTokens()).toBe(0);
    advance(DAY);
    expect(await auth.purgeStaleRefreshTokens()).toBe(1);
    expect(staffRefreshTokenRepository.rows.size).toBe(0);
  });

  test("purges in batches until nothing stale is left", async () => {
    const { auth, staffRefreshTokenRepository, advance } = setup([RINA]);
    for (let i = 0; i < 5; i++) {
      const s = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });
      await auth.logoutStaff({ refreshToken: s.refreshToken });
    }
    advance(2 * DAY);
    expect(await auth.purgeStaleRefreshTokens({ batchSize: 2 })).toBe(5);
    expect(staffRefreshTokenRepository.rows.size).toBe(0);
  });
});

describe("authenticateStaff", () => {
  test("returns the active account behind a valid token", async () => {
    const { auth, tokens } = setup([RINA]);
    const { token } = await tokens.issueStaffToken(7);
    expect(await auth.authenticateStaff({ token })).toMatchObject({ staff: { id: 7, role: "AGENT" }, expiresAt: new Date(T0.getTime() + 3600_000) });
  });

  test("null for garbage, expired, unknown account, deactivated account and other token kinds", async () => {
    const { auth, tokens, staffRepository, advance } = setup([RINA, { id: 8, email: "off@bni.co.id", password: "x", active: false }]);
    expect(await auth.authenticateStaff({ token: "garbage" })).toBeNull();
    expect(await auth.authenticateStaff({ token: (await tokens.issueStaffToken(99)).token })).toBeNull();
    expect(await auth.authenticateStaff({ token: (await tokens.issueStaffToken(8)).token })).toBeNull();
    expect(await auth.authenticateStaff({ token: (await tokens.issueGuestToken({ callUuid: "C1", deviceId: "d", guestName: "B", guestPhone: null })).token })).toBeNull();
    expect(await auth.authenticateStaff({ token: (await tokens.issueCallToken({ callUuid: "C1", role: "AGENT", deviceId: "staff-7", staffId: 7 })).token })).toBeNull();

    const { token } = await tokens.issueStaffToken(7);
    expect(await auth.authenticateStaff({ token })).not.toBeNull();
    staffRepository.rows.get(7)!.deactivate(T0); // takes effect at once (decision 3)
    expect(await auth.authenticateStaff({ token })).toBeNull();

    const fresh = (await tokens.issueStaffToken(7)).token;
    advance(3601_000);
    expect(await auth.authenticateStaff({ token: fresh })).toBeNull();
  });

  test("the role comes from the database, not the token", async () => {
    const { auth, tokens, staffRepository } = setup([{ id: 5, email: "a@bni.co.id", password: "x", role: "ADMIN" }]);
    const { token } = await tokens.issueStaffToken(5);
    expect((await auth.authenticateStaff({ token }))?.staff.role).toBe("ADMIN");
    staffRepository.rows.set(5, Staff.restore({ ...staffRepository.rows.get(5)!.snapshot(), role: "SUPERVISOR" }));
    expect((await auth.authenticateStaff({ token }))?.staff.role).toBe("SUPERVISOR");
  });
});

describe("authenticateCaller", () => {
  const CUSTOMER: WondrCustomer = { cif: "CIF-1", wondrUserId: "w-1", fullName: "Nadia", phone: "0812", deviceId: "dev-1", expiresAt: T0 };
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const fakeRs256 = `${b64({ alg: "RS256", kid: "k" })}.${b64({})}.sig`;

  test("guest token → GUEST identity with the call it is good for", async () => {
    const { auth } = setup();
    const { token, callUuid } = await auth.startGuestSession({ deviceId: "dev-9", guestName: "Budi", guestPhone: "0813" });
    expect(await auth.authenticateCaller({ token })).toEqual({ type: "GUEST", callUuid, deviceId: "dev-9", guestName: "Budi", guestPhone: "0813" });
  });

  test("call token of role CALLER → CALL_TOKEN identity; of role AGENT → null", async () => {
    const { auth, tokens } = setup();
    const caller = await tokens.issueCallToken({ callUuid: "C1", role: "CALLER", deviceId: "dev-1", staffId: null });
    expect(await auth.authenticateCaller({ token: caller.token })).toEqual({ type: "CALL_TOKEN", callUuid: "C1", deviceId: "dev-1" });
    const agent = await tokens.issueCallToken({ callUuid: "C1", role: "AGENT", deviceId: "staff-7", staffId: 7 });
    expect(await auth.authenticateCaller({ token: agent.token })).toBeNull();
  });

  test("an RS256 token goes to the Wondr verifier and becomes a customer identity without expiresAt", async () => {
    const { auth, wondr } = setup();
    wondr.result = CUSTOMER;
    const identity = await auth.authenticateCaller({ token: fakeRs256 });
    expect(identity).toEqual({ type: "AUTHENTICATED", cif: "CIF-1", wondrUserId: "w-1", fullName: "Nadia", phone: "0812", deviceId: "dev-1" });
    wondr.result = null;
    expect(await auth.authenticateCaller({ token: fakeRs256 })).toBeNull();
  });

  test("staff tokens and unknown algorithms are not callers, and never reach the Wondr verifier", async () => {
    const { auth, tokens, wondr } = setup([RINA]);
    expect(await auth.authenticateCaller({ token: (await tokens.issueStaffToken(7)).token })).toBeNull();
    expect(await auth.authenticateCaller({ token: `${b64({ alg: "none" })}.${b64({})}.` })).toBeNull();
    expect(await auth.authenticateCaller({ token: `${b64({ alg: "HS512" })}.${b64({})}.x` })).toBeNull();
    for (const t of ["", "x", "a.b.c", "....", `${b64("string")}.x.y`, `${b64(null)}.x.y`, `${b64({ alg: 5 })}.x.y`]) {
      expect(await auth.authenticateCaller({ token: t })).toBeNull();
    }
    expect(wondr.seen).toEqual([]);
  });

  test("an HS256 token cannot be passed off as a Wondr token", async () => {
    const { auth, tokens, wondr } = setup();
    wondr.result = CUSTOMER; // would accept anything it is asked
    const { token } = await tokens.issueGuestToken({ callUuid: "C1", deviceId: "d", guestName: "B", guestPhone: null });
    expect((await auth.authenticateCaller({ token }))?.type).toBe("GUEST");
    expect(wondr.seen).toEqual([]);
  });

  test("a Wondr outage propagates as an error, not as 'no caller'", async () => {
    const { auth, wondr } = setup();
    wondr.error = Object.assign(new Error("down"), { code: "SERVICE_UNAVAILABLE" });
    await expect(auth.authenticateCaller({ token: fakeRs256 })).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  });
});

describe("startGuestSession", () => {
  test("issues a guest token bound to a fresh call uuid", async () => {
    const { auth, tokens } = setup();
    const a = await auth.startGuestSession({ deviceId: "dev-1", guestName: "Budi", guestPhone: null });
    const b = await auth.startGuestSession({ deviceId: "dev-1", guestName: "Budi", guestPhone: null });
    expect(a.callUuid).toMatch(/^[0-9A-Z]{26}$/);
    expect(a.callUuid).not.toBe(b.callUuid);
    expect(await tokens.verifyGuestToken(a.token)).toEqual({ callUuid: a.callUuid, deviceId: "dev-1", guestName: "Budi", guestPhone: null, expiresAt: a.expiresAt });
    expect(a.expiresAt).toEqual(new Date(T0.getTime() + 900_000));
  });
});
