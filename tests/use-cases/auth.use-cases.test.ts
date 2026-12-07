import { describe, expect, test } from "bun:test";
import { Staff } from "../../src/entities/staff/staff.entity";
import { FakeHasher, FakeStaffRepo, type Account } from "../policies/auth-fakes";
import type { WondrCustomer, WondrTokenVerifier } from "../../src/gateways/wondr-auth/wondr-token-verifier";
import type { Tx } from "../../src/repositories/types";
import { makeTokenService } from "../../src/shared/tokens";
import { makeAuthUseCases, type AuthUseCaseDeps } from "../../src/use-cases/auth.use-cases";

const T0 = new Date("2026-12-07T08:00:00Z");
const fakeTx = {} as Tx;
const SECRET = "test-secret-test-secret-test-secret-123";

function setup(accounts: Account[] = []) {
  const staffRepository = new FakeStaffRepo();
  for (const a of accounts) staffRepository.add(a);
  const passwordHasher = new FakeHasher();
  let now = T0;
  const tokens = makeTokenService({ secret: SECRET, staffTtlSec: 3600, guestTtlSec: 900, callTtlSec: 1800, clock: () => now });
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
    passwordHasher,
    tokens,
    wondrTokenVerifier,
    transaction: (fn) => fn(fakeTx),
    clock: () => now,
  };
  return { auth: makeAuthUseCases(deps), staffRepository, passwordHasher, tokens, wondr, advance: (ms: number) => void (now = new Date(now.getTime() + ms)) };
}

const RINA = { id: 7, email: "rina@bni.co.id", password: "s3cret-pass", role: "AGENT" as const };

describe("loginStaff", () => {
  test("returns a staff token for the account and records last_login_at", async () => {
    const { auth, tokens, staffRepository } = setup([RINA]);
    const session = await auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" });
    expect(session.staff).toMatchObject({ id: 7, role: "AGENT", email: "rina@bni.co.id", lastLoginAt: T0 });
    expect(JSON.stringify(session)).not.toContain("hash(");
    expect(await tokens.verifyStaffToken(session.token)).toEqual({ staffId: 7, expiresAt: session.expiresAt });
    expect(staffRepository.rows.get(7)!.snapshot().lastLoginAt).toEqual(T0);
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
    const { passwordHasher, staffRepository, tokens, wondr } = setup([RINA]);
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

    const b = setup([RINA]);
    b.staffRepository.conflicts = 3;
    await expect(b.auth.loginStaff({ email: "rina@bni.co.id", password: "s3cret-pass" })).rejects.toMatchObject({ status: 409 });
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
