import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { makeAuthController } from "../../src/controllers/auth.controller";
import { makeAuthRoutes } from "../../src/routes/auth.routes";
import { setupLogger } from "../../src/shared/logger";
import type { StaffUseCases } from "../../src/use-cases/staff.use-cases";
import type { RateLimitConfig } from "../../src/policies/policies";
import { makeAuthKit, TEST_RATE_LIMITS, T0 } from "../policies/auth-fakes";
import { listen, send } from "./test-server";

// Everything here runs the real policies, real tokens and the real auth use cases over in-memory fakes.
function build(rateLimits: RateLimitConfig) {
  const kit = makeAuthKit(rateLimits);
  const staffUseCases: Pick<StaffUseCases, "getStaff"> = {
    async getStaff({ id }) {
      const s = await kit.staffRepository.findSummaryById(id);
      if (!s) throw new Error("unknown");
      return s;
    },
  };
  const routes = Router().use(
    "/api",
    makeAuthRoutes({ controller: makeAuthController({ authUseCases: kit.authUseCases, staffUseCases }), policies: kit.policies }),
  );
  return { kit, routes };
}

const servers: Server[] = [];
// Invalid requests count against the address limit too, so tests that send many use a roomy one.
const ROOMY: RateLimitConfig = { ...TEST_RATE_LIMITS, guestSessionPerIp: 100, staffLoginPerIp: 100, staffRefreshPerIp: 100 };
async function start(o: { trustProxyHops?: number; rateLimits?: RateLimitConfig } = {}) {
  const { kit, routes } = build(o.rateLimits ?? ROOMY);
  const { base, server: s } = await listen(routes, { trustProxyHops: o.trustProxyHops });
  servers.push(s);
  return { kit, base };
}
beforeAll(() => setupLogger("silent"));
afterAll(() => servers.forEach((s) => s.close()));

describe("POST /api/auth/staff/login", () => {
  test("logs in, returns a 15m bearer token + 7d refresh token usable on /me, never the hash", async () => {
    const { kit, base } = await start();
    const staff = await kit.addStaff("AGENT");
    const login = await send(base, "POST", "/api/auth/staff/login", { body: { email: ` ${staff.email.toUpperCase()} `, password: "s3cret-pass" } });
    expect(login.status).toBe(200);
    expect(login.headers.get("cache-control")).toBe("no-store");
    const data = login.body.data as {
      token: string;
      tokenType: string;
      expiresAt: string;
      refreshToken: string;
      refreshExpiresAt: string;
      staff: Record<string, unknown>;
    };
    expect(data.tokenType).toBe("Bearer");
    expect(new Date(data.expiresAt).getTime()).toBe(T0.getTime() + 900_000);
    expect(data.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Date(data.refreshExpiresAt).getTime()).toBe(T0.getTime() + 7 * 86_400_000);
    expect(data.staff).toMatchObject({ id: staff.id, role: "AGENT", email: staff.email, lastLoginAt: T0.toISOString() });
    expect(JSON.stringify(login.body)).not.toContain("hash(");

    const me = await send(base, "GET", "/api/auth/staff/me", { token: data.token });
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({ id: staff.id, role: "AGENT", agent: { employeeCode: `E${staff.id}` } });
  });

  test("unknown email, wrong password and deactivated account answer identically", async () => {
    const { kit, base } = await start();
    const active = await kit.addStaff("AGENT");
    const inactive = await kit.addStaff("ADMIN", { active: false });
    const answers = [];
    for (const body of [
      { email: "nobody@bni.co.id", password: "s3cret-pass" },
      { email: active.email, password: "wrong-pass" },
      { email: inactive.email, password: "s3cret-pass" },
    ]) {
      const res = await send(base, "POST", "/api/auth/staff/login", { body });
      answers.push({ status: res.status, error: res.body.error });
    }
    expect(answers[0]).toEqual({ status: 401, error: { code: "UNAUTHORIZED", message: "Invalid email or password" } });
    expect(answers[1]).toEqual(answers[0]!);
    expect(answers[2]).toEqual(answers[0]!);
  });

  test("validates the body without hinting at accounts", async () => {
    const { base } = await start();
    expect((await send(base, "POST", "/api/auth/staff/login", { body: {} })).status).toBe(400);
    expect((await send(base, "POST", "/api/auth/staff/login", { body: { email: "a@b.c", password: "x".repeat(73) } })).status).toBe(400);
    expect((await send(base, "POST", "/api/auth/staff/login", { body: { email: ["a@b.c"], password: "x" } })).status).toBe(400);
  });

  test("is rate limited per client address, with Retry-After, and a spoofed X-Forwarded-For does not help", async () => {
    const { base } = await start({ rateLimits: TEST_RATE_LIMITS }); // 4 per window
    const attempt = (xff?: string) =>
      send(base, "POST", "/api/auth/staff/login", { body: { email: "x@bni.co.id", password: "wrong-pass" }, headers: xff ? { "x-forwarded-for": xff } : {} });
    for (let i = 0; i < 4; i++) expect((await attempt(`10.0.0.${i}`)).status).toBe(401);
    const limited = await attempt("10.9.9.9");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("900");
    expect(limited.body.error?.code).toBe("TOO_MANY_REQUESTS");
  });

  test("behind one trusted proxy the limit is per real client", async () => {
    const { base } = await start({ trustProxyHops: 1, rateLimits: TEST_RATE_LIMITS });
    const attempt = (client: string) =>
      send(base, "POST", "/api/auth/staff/login", { body: { email: "x@bni.co.id", password: "wrong-pass" }, headers: { "x-forwarded-for": `6.6.6.6, ${client}` } });
    for (let i = 0; i < 4; i++) expect((await attempt("198.51.100.1")).status).toBe(401);
    expect((await attempt("198.51.100.1")).status).toBe(429);
    expect((await attempt("198.51.100.2")).status).toBe(401);
  });
});

describe("GET /api/auth/staff/me", () => {
  test("needs a valid staff token of an active account", async () => {
    const { kit, base } = await start();
    const staff = await kit.addStaff("SUPERVISOR");
    expect((await send(base, "GET", "/api/auth/staff/me", { token: staff.token })).status).toBe(200);
    expect((await send(base, "GET", "/api/auth/staff/me")).status).toBe(401);
    expect((await send(base, "GET", "/api/auth/staff/me", { token: "garbage" })).status).toBe(401);

    kit.staffRepository.rows.get(staff.id)!.deactivate(T0);
    const res = await send(base, "GET", "/api/auth/staff/me", { token: staff.token });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
  });

  test("a guest token is not a staff token", async () => {
    const { kit, base } = await start();
    const guest = await kit.authUseCases.startGuestSession({ deviceId: "d", guestName: "B", guestPhone: null });
    expect((await send(base, "GET", "/api/auth/staff/me", { token: guest.token })).status).toBe(401);
  });
});

describe("POST /api/auth/staff/refresh & POST /api/auth/staff/logout", () => {
  test("rotates refresh token after access token expires, detects reuse theft, and revokes on logout", async () => {
    const { kit, base } = await start();
    const staff = await kit.addStaff("SUPERVISOR");
    const login = await send(base, "POST", "/api/auth/staff/login", { body: { email: staff.email, password: "s3cret-pass" } });
    const s1 = login.body.data as { token: string; refreshToken: string };

    // Advance 20 minutes: access token (15m) is now expired, refresh token (7d) is still active.
    kit.clock.now = new Date(T0.getTime() + 20 * 60_000);
    expect((await send(base, "GET", "/api/auth/staff/me", { token: s1.token })).status).toBe(401);

    const refreshed = await send(base, "POST", "/api/auth/staff/refresh", { body: { refreshToken: s1.refreshToken } });
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get("cache-control")).toBe("no-store");
    const s2 = refreshed.body.data as { token: string; refreshToken: string; expiresAt: string; refreshExpiresAt: string };
    expect(s2.token).not.toBe(s1.token);
    expect(s2.refreshToken).not.toBe(s1.refreshToken);
    expect(new Date(s2.expiresAt).getTime()).toBe(kit.clock.now.getTime() + 900_000);
    expect((await send(base, "GET", "/api/auth/staff/me", { token: s2.token })).status).toBe(200);

    // Reusing the rotated s1.refreshToken triggers theft detection and invalidates s2.refreshToken too.
    const theft = await send(base, "POST", "/api/auth/staff/refresh", { body: { refreshToken: s1.refreshToken } });
    expect(theft.status).toBe(401);
    expect(theft.body.error).toEqual({ code: "UNAUTHORIZED", message: "Invalid or expired refresh token" });
    expect((await send(base, "POST", "/api/auth/staff/refresh", { body: { refreshToken: s2.refreshToken } })).status).toBe(401);

    // Fresh login -> explicit logout revokes refresh token even without an Authorization header.
    const login2 = await send(base, "POST", "/api/auth/staff/login", { body: { email: staff.email, password: "s3cret-pass" } });
    const s3 = login2.body.data as { refreshToken: string };
    const logout = await send(base, "POST", "/api/auth/staff/logout", { body: { refreshToken: s3.refreshToken } });
    expect(logout.status).toBe(200);
    expect(logout.headers.get("cache-control")).toBe("no-store");
    expect(logout.body.data).toEqual({ revoked: true });
    expect((await send(base, "POST", "/api/auth/staff/refresh", { body: { refreshToken: s3.refreshToken } })).status).toBe(401);
  });

  test("validates refresh and logout bodies", async () => {
    const { base } = await start();
    for (const path of ["/api/auth/staff/refresh", "/api/auth/staff/logout"]) {
      for (const bad of [{}, { refreshToken: "" }, { refreshToken: "   " }, { refreshToken: "x".repeat(257) }, { refreshToken: 123 }]) {
        expect((await send(base, "POST", path, { body: bad })).status).toBe(400);
      }
    }
  });

  test("rate limits refresh and logout independently per client IP", async () => {
    const { base } = await start({ rateLimits: { ...TEST_RATE_LIMITS, staffRefreshPerIp: 3 } });
    for (let i = 0; i < 3; i++) {
      expect((await send(base, "POST", "/api/auth/staff/refresh", { body: { refreshToken: "bad-token" } })).status).toBe(401);
    }
    const limitedRefresh = await send(base, "POST", "/api/auth/staff/refresh", { body: { refreshToken: "bad-token" } });
    expect(limitedRefresh.status).toBe(429);
    expect(limitedRefresh.headers.get("retry-after")).toBe("900");

    // Logout has its own independent limiter window.
    for (let i = 0; i < 3; i++) {
      expect((await send(base, "POST", "/api/auth/staff/logout", { body: { refreshToken: "bad-token" } })).status).toBe(200);
    }
    expect((await send(base, "POST", "/api/auth/staff/logout", { body: { refreshToken: "bad-token" } })).status).toBe(429);
  });
});

describe("POST /api/guest/session", () => {
  const body = { deviceId: " dev-1 ", guestName: " Budi ", guestPhone: " 0812 ", callReason: "BLOCK_CARD" };

  test("issues a 15-minute single-call token and the uuid of that call", async () => {
    const { kit, base } = await start();
    const res = await send(base, "POST", "/api/guest/session", { body });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const data = res.body.data as { token: string; tokenType: string; expiresAt: string; callUuid: string };
    expect(new Date(data.expiresAt).getTime()).toBe(T0.getTime() + 900_000);
    expect(data.callUuid).toMatch(/^[0-9A-Z]{26}$/);
    expect(await kit.tokens.verifyGuestToken(data.token)).toMatchObject({ callUuid: data.callUuid, deviceId: "dev-1", guestName: "Budi", guestPhone: "0812" });
    expect(Object.keys(data).sort()).toEqual(["callUuid", "expiresAt", "token", "tokenType"]);
  });

  test("only the device is needed: name and phone are optional and blank means none", async () => {
    const { kit, base } = await start();
    for (const body of [{ deviceId: "d1" }, { deviceId: "d2", guestName: null, guestPhone: null }, { deviceId: "d3", guestName: "   ", guestPhone: "  " }]) {
      const res = await send(base, "POST", "/api/guest/session", { body });
      expect(res.status).toBe(201);
      expect(await kit.tokens.verifyGuestToken((res.body.data as { token: string }).token)).toMatchObject({ deviceId: body.deviceId, guestName: null, guestPhone: null });
    }
  });

  test("limits match the call columns", async () => {
    const { base } = await start();

    for (const bad of [
      { guestName: "B" },
      { deviceId: "d".repeat(65), guestName: "B" },
      { deviceId: "d2", guestName: "B".repeat(101) },
      { deviceId: "d3", guestName: "B", guestPhone: "0".repeat(21) },
    ]) {
      expect((await send(base, "POST", "/api/guest/session", { body: bad })).status).toBe(400);
    }
  });

  test("needs no credentials, and a staff token does not matter", async () => {
    const { kit, base } = await start();
    const staff = await kit.addStaff("ADMIN");
    expect((await send(base, "POST", "/api/guest/session", { token: staff.token, body: { deviceId: "d", guestName: "B" } })).status).toBe(201);
  });

  test("is limited per device (3) with the same body however the address varies", async () => {
    const { base } = await start();
    const go = (deviceId: string) => send(base, "POST", "/api/guest/session", { body: { deviceId, guestName: "B" } });
    for (let i = 0; i < 3; i++) expect((await go("dev-A")).status).toBe(201);
    const limited = await go("dev-A");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await go(" dev-A ")).status).toBe(429); // padding does not make a new device
    expect((await go("dev-B")).status).toBe(201);
  });

  test("is limited per address (5) across devices", async () => {
    const { base } = await start({ rateLimits: TEST_RATE_LIMITS });
    const go = (deviceId: string) => send(base, "POST", "/api/guest/session", { body: { deviceId, guestName: "B" } });
    for (let i = 0; i < 5; i++) expect((await go(`dev-${i}`)).status).toBe(201);
    expect((await go("dev-fresh")).status).toBe(429);
  });

  test("malformed or non-object bodies are 400 or counted by address, never a crash", async () => {
    const { base } = await start();
    for (const body of [null, [], "str", 5, { deviceId: 5, guestName: "B" }, { deviceId: { a: 1 }, guestName: "B" }]) {
      const res = await send(base, "POST", "/api/guest/session", { body });
      expect([400, 429]).toContain(res.status);
    }
  });
});

describe("caching", () => {
  test("credentials are never cacheable, but other API routes are left alone", async () => {
    const { kit, base } = await start();
    const staff = await kit.addStaff("ADMIN");
    for (const res of [
      await send(base, "POST", "/api/auth/staff/login", { body: { email: staff.email, password: "s3cret-pass" } }),
      await send(base, "POST", "/api/auth/staff/refresh", { body: { refreshToken: "any-token" } }),
      await send(base, "POST", "/api/auth/staff/logout", { body: { refreshToken: "any-token" } }),
      await send(base, "GET", "/api/auth/staff/me", { token: staff.token }),
      await send(base, "POST", "/api/guest/session", { body: { deviceId: "d", guestName: "B" } }),
    ]) {
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect((await send(base, "GET", "/api/other")).headers.get("cache-control")).toBeNull();
  });
});
