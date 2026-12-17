import { describe, expect, test } from "bun:test";
import { SignJWT } from "jose";
import { hashRefreshToken, makeTokenService } from "../../src/shared/tokens";

const SECRET = "test-secret-test-secret-test-secret-123";
const T0 = new Date("2026-12-07T08:00:00Z");

function setup(opts: { secret?: string; staffTtlSec?: number; guestTtlSec?: number; callTtlSec?: number } = {}) {
  let now = T0;
  const tokens = makeTokenService({
    secret: opts.secret ?? SECRET,
    staffTtlSec: opts.staffTtlSec ?? 3600,
    guestTtlSec: opts.guestTtlSec ?? 900,
    callTtlSec: opts.callTtlSec ?? 1800,
    clock: () => now,
  });
  return { tokens, advance: (ms: number) => void (now = new Date(now.getTime() + ms)) };
}

const GUEST = { callUuid: "01HZZZZZZZZZZZZZZZZZZZZZZZ", deviceId: "dev-1", guestName: "Budi", guestPhone: "0812" };
const CALLER = { callUuid: "CALL-1", role: "CALLER" as const, deviceId: "dev-1", staffId: null };
const AGENT = { callUuid: "CALL-1", role: "AGENT" as const, deviceId: "staff-7", staffId: 7 };

/** A token a hostile client could forge or misuse: same secret (a leaked one) but chosen audience/claims. */
async function sign(
  claims: Record<string, unknown>,
  o: { aud?: string; iss?: string; alg?: string; exp?: number; secret?: string } = {},
): Promise<string> {
  const iat = Math.floor(T0.getTime() / 1000);
  return new SignJWT(claims)
    .setProtectedHeader({ alg: o.alg ?? "HS256" })
    .setIssuer(o.iss ?? "wondr-cs-backend")
    .setAudience(o.aud ?? "cs-staff")
    .setIssuedAt(iat)
    .setExpirationTime(o.exp ?? iat + 600)
    .sign(new TextEncoder().encode(o.secret ?? SECRET));
}

describe("makeTokenService", () => {
  test("rejects a secret shorter than 32 characters", () => {
    expect(() => makeTokenService({ secret: "short", staffTtlSec: 1, guestTtlSec: 1, callTtlSec: 1 })).toThrow();
  });

  test("staff token round trip, expiry follows the TTL", async () => {
    const { tokens } = setup({ staffTtlSec: 3600 });
    const issued = await tokens.issueStaffToken(7);
    expect(issued.expiresAt).toEqual(new Date(T0.getTime() + 3600_000));
    expect(await tokens.verifyStaffToken(issued.token)).toEqual({ staffId: 7, expiresAt: issued.expiresAt });
  });

  test("guest token round trip keeps every claim", async () => {
    const { tokens } = setup();
    const issued = await tokens.issueGuestToken(GUEST);
    expect(await tokens.verifyGuestToken(issued.token)).toEqual({ ...GUEST, expiresAt: issued.expiresAt });
    const noPhone = await tokens.issueGuestToken({ ...GUEST, guestPhone: null });
    expect((await tokens.verifyGuestToken(noPhone.token))?.guestPhone).toBeNull();
    const anonymous = await tokens.issueGuestToken({ ...GUEST, guestName: null, guestPhone: null });
    expect(await tokens.verifyGuestToken(anonymous.token)).toEqual({ ...GUEST, guestName: null, guestPhone: null, expiresAt: anonymous.expiresAt });
  });

  test("call token round trip for both sides", async () => {
    const { tokens } = setup();
    const c = await tokens.issueCallToken(CALLER);
    expect(await tokens.verifyCallToken(c.token)).toEqual({ ...CALLER, expiresAt: c.expiresAt });
    const a = await tokens.issueCallToken(AGENT);
    expect(await tokens.verifyCallToken(a.token)).toEqual({ ...AGENT, expiresAt: a.expiresAt });
  });

  test("a token expires exactly at its expiry", async () => {
    const { tokens, advance } = setup({ staffTtlSec: 60 });
    const { token } = await tokens.issueStaffToken(7);
    advance(59_000);
    expect(await tokens.verifyStaffToken(token)).not.toBeNull();
    advance(1_000);
    expect(await tokens.verifyStaffToken(token)).toBeNull();
  });

  test("one kind never passes as another (distinct audiences)", async () => {
    const { tokens } = setup();
    const staff = (await tokens.issueStaffToken(7)).token;
    const guest = (await tokens.issueGuestToken(GUEST)).token;
    const call = (await tokens.issueCallToken(CALLER)).token;

    expect(await tokens.verifyGuestToken(staff)).toBeNull();
    expect(await tokens.verifyCallToken(staff)).toBeNull();
    expect(await tokens.verifyStaffToken(guest)).toBeNull();
    expect(await tokens.verifyCallToken(guest)).toBeNull();
    expect(await tokens.verifyStaffToken(call)).toBeNull();
    expect(await tokens.verifyGuestToken(call)).toBeNull();
  });

  test("a guest token cannot be turned into a staff token by claim names alone", async () => {
    const { tokens } = setup();
    // Right claims for staff, wrong audience.
    expect(await tokens.verifyStaffToken(await sign({}, { aud: "cs-guest" }))).toBeNull();
    expect(await tokens.verifyStaffToken(await sign({ sub: "7" }, { aud: "cs-guest" }))).toBeNull();
    expect(await tokens.verifyStaffToken(await sign({ sub: "7" }))).toEqual({ staffId: 7, expiresAt: expect.any(Date) });
  });

  test("pins HS256: other HMAC sizes, none and asymmetric algorithms are refused", async () => {
    const { tokens } = setup();
    expect(await tokens.verifyStaffToken(await sign({ sub: "7" }, { alg: "HS512" }))).toBeNull();
    expect(await tokens.verifyStaffToken(await sign({ sub: "7" }, { alg: "HS384" }))).toBeNull();

    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const none = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "7", iss: "wondr-cs-backend", aud: "cs-staff", exp: Math.floor(T0.getTime() / 1000) + 600 })}.`;
    expect(await tokens.verifyStaffToken(none)).toBeNull();
    const rs = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ sub: "7", iss: "wondr-cs-backend", aud: "cs-staff", exp: Math.floor(T0.getTime() / 1000) + 600 })}.AAAA`;
    expect(await tokens.verifyStaffToken(rs)).toBeNull();
  });

  test("wrong secret, wrong issuer and missing expiry are refused", async () => {
    const { tokens } = setup();
    expect(await tokens.verifyStaffToken(await sign({ sub: "7" }, { secret: "another-secret-another-secret-12345" }))).toBeNull();
    expect(await tokens.verifyStaffToken(await sign({ sub: "7" }, { iss: "someone-else" }))).toBeNull();

    const noExp = await new SignJWT({ sub: "7" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("wondr-cs-backend")
      .setAudience("cs-staff")
      .sign(new TextEncoder().encode(SECRET));
    expect(await tokens.verifyStaffToken(noExp)).toBeNull();
  });

  test("a tampered payload fails the signature", async () => {
    const { tokens } = setup();
    const [h, , s] = (await tokens.issueStaffToken(7)).token.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ sub: "1", iss: "wondr-cs-backend", aud: "cs-staff", exp: Math.floor(T0.getTime() / 1000) + 600 }),
    ).toString("base64url");
    expect(await tokens.verifyStaffToken(`${h}.${forgedPayload}.${s}`)).toBeNull();
  });

  test("malformed claims are refused, not thrown", async () => {
    const { tokens } = setup();
    for (const sub of ["0", "-1", "abc", "7.5", "1e3", "", " 7", "9007199254740993"]) {
      expect(await tokens.verifyStaffToken(await sign({ sub }))).toBeNull();
    }
    expect(await tokens.verifyStaffToken(await sign({ sub: 7 }))).toBeNull();

    const call = (c: Record<string, unknown>) => sign(c, { aud: "cs-call" });
    const ok = { call: "CALL-1", role: "CALLER", dev: "dev-1", sid: null };
    expect(await tokens.verifyCallToken(await call(ok))).not.toBeNull();
    expect(await tokens.verifyCallToken(await call({ ...ok, role: "ADMIN" }))).toBeNull();
    expect(await tokens.verifyCallToken(await call({ ...ok, call: "" }))).toBeNull();
    expect(await tokens.verifyCallToken(await call({ ...ok, dev: undefined }))).toBeNull();
    // A caller token carrying a staff id, or an agent token without one, is inconsistent.
    expect(await tokens.verifyCallToken(await call({ ...ok, sid: 7 }))).toBeNull();
    expect(await tokens.verifyCallToken(await call({ ...ok, role: "AGENT", dev: "staff-7", sid: null }))).toBeNull();
    // An agent's device id is staff-<id>.
    expect(await tokens.verifyCallToken(await call({ ...ok, role: "AGENT", dev: "staff-8", sid: 7 }))).toBeNull();
    expect(await tokens.verifyCallToken(await call({ ...ok, role: "AGENT", dev: "staff-7", sid: 7 }))).not.toBeNull();
  });

  test("garbage input never throws", async () => {
    const { tokens } = setup();
    for (const t of ["", "x", "a.b.c", "....", "Bearer abc", " ", "\u0000", "a".repeat(100_000)]) {
      expect(await tokens.verifyStaffToken(t)).toBeNull();
      expect(await tokens.verifyGuestToken(t)).toBeNull();
      expect(await tokens.verifyCallToken(t)).toBeNull();
    }
    expect(await tokens.verifyStaffToken(undefined as unknown as string)).toBeNull();
  });

  test("two tokens for the same input differ (jti)", async () => {
    const { tokens } = setup();
    expect((await tokens.issueStaffToken(7)).token).not.toBe((await tokens.issueStaffToken(7)).token);
  });

  test("staff refresh token is opaque 256-bit base64url, hashed with SHA-256, default 7d TTL, never verifies as a JWT", async () => {
    const { tokens } = setup();
    const a = tokens.issueStaffRefreshToken();
    const b = tokens.issueStaffRefreshToken();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.tokenHash).toBe(hashRefreshToken(a.token));
    expect(a.expiresAt).toEqual(new Date(T0.getTime() + 7 * 86_400_000));
    expect(await tokens.verifyStaffToken(a.token)).toBeNull();
    expect(await tokens.verifyGuestToken(a.token)).toBeNull();
    expect(await tokens.verifyCallToken(a.token)).toBeNull();

    const custom = makeTokenService({ secret: SECRET, staffTtlSec: 900, staffRefreshTtlSec: 3600, guestTtlSec: 900, callTtlSec: 1800, clock: () => T0 });
    expect(custom.issueStaffRefreshToken().expiresAt).toEqual(new Date(T0.getTime() + 3600_000));
  });
});

describe("recording tokens", () => {
  const CLAIMS = { callUuid: "CALL-1", staffId: 7, tokenId: "tok-1" };

  test("round trip with the configured TTL (default 300 s)", async () => {
    const { tokens } = setup();
    const issued = await tokens.issueRecordingToken(CLAIMS);
    expect(issued.expiresAt).toEqual(new Date(T0.getTime() + 300_000));
    expect(await tokens.verifyRecordingToken(issued.token)).toEqual({ ...CLAIMS, expiresAt: issued.expiresAt });
  });

  test("expires after its TTL", async () => {
    const { tokens, advance } = setup();
    const { token } = await tokens.issueRecordingToken(CLAIMS);
    advance(301_000);
    expect(await tokens.verifyRecordingToken(token)).toBeNull();
  });

  test("custom TTL", async () => {
    const tokens = makeTokenService({ secret: SECRET, staffTtlSec: 1, guestTtlSec: 1, callTtlSec: 1, recordingTtlSec: 60, clock: () => T0 });
    expect((await tokens.issueRecordingToken(CLAIMS)).expiresAt).toEqual(new Date(T0.getTime() + 60_000));
  });

  test("is not accepted as any other kind, and no other kind is accepted as a recording token", async () => {
    const { tokens } = setup();
    const { token } = await tokens.issueRecordingToken(CLAIMS);
    expect(await tokens.verifyStaffToken(token)).toBeNull();
    expect(await tokens.verifyGuestToken(token)).toBeNull();
    expect(await tokens.verifyCallToken(token)).toBeNull();
    expect(await tokens.verifyRecordingToken((await tokens.issueStaffToken(7)).token)).toBeNull();
    expect(await tokens.verifyRecordingToken((await tokens.issueCallToken(AGENT)).token)).toBeNull();
    expect(await tokens.verifyRecordingToken("garbage")).toBeNull();
  });

  test("a wrong audience or missing claims is refused", async () => {
    const { tokens } = setup();
    expect(await tokens.verifyRecordingToken(await sign({ call: "C", sid: 7, tid: "t" }, { aud: "cs-staff" }))).toBeNull();
    expect(await tokens.verifyRecordingToken(await sign({ call: "C", sid: 7 }, { aud: "wondr-care/recording" }))).toBeNull();
    expect(await tokens.verifyRecordingToken(await sign({ call: "C", sid: 7, tid: "t" }, { aud: "wondr-care/recording" }))).not.toBeNull();
  });
});
