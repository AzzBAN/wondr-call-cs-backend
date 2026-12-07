import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { createApp } from "../../src/app";
import { clientIpKey, makeRateLimiter, rateLimit } from "../../src/policies/rate-limit";
import { setupLogger } from "../../src/shared/logger";

const T0 = new Date("2026-12-07T08:00:00Z");
function limiter(o: { limit?: number; windowMs?: number; maxKeys?: number } = {}) {
  let now = T0;
  const l = makeRateLimiter({ limit: o.limit ?? 3, windowMs: o.windowMs ?? 60_000, maxKeys: o.maxKeys, clock: () => now });
  return { l, advance: (ms: number) => void (now = new Date(now.getTime() + ms)) };
}

describe("makeRateLimiter", () => {
  test("allows up to the limit per window, then refuses with the time left", () => {
    const { l, advance } = limiter({ limit: 3, windowMs: 60_000 });
    expect([l.hit("a"), l.hit("a"), l.hit("a")].map((r) => r.allowed)).toEqual([true, true, true]);
    advance(10_000);
    expect(l.hit("a")).toEqual({ allowed: false, retryAfterSec: 50 });
    expect(l.hit("b").allowed).toBe(true); // keys are independent
  });

  test("a new window starts when the old one ends", () => {
    const { l, advance } = limiter({ limit: 1, windowMs: 1000 });
    expect(l.hit("a").allowed).toBe(true);
    expect(l.hit("a").allowed).toBe(false);
    advance(1000);
    expect(l.hit("a").allowed).toBe(true);
  });

  test("denied requests do not extend the window", () => {
    const { l, advance } = limiter({ limit: 1, windowMs: 1000 });
    l.hit("a");
    advance(900);
    l.hit("a");
    advance(100);
    expect(l.hit("a").allowed).toBe(true);
  });

  test("memory is bounded: expired keys are dropped and the oldest is evicted when full", () => {
    const { l, advance } = limiter({ limit: 5, windowMs: 1000, maxKeys: 100 });
    for (let i = 0; i < 100_000; i++) l.hit(`k${i}`);
    expect(l.size).toBeLessThanOrEqual(100);
    advance(1000);
    l.hit("fresh");
    expect(l.size).toBe(1);
  });

  test("when full of live keys, the newest key is still counted (attacker cannot disable the limiter)", () => {
    const { l } = limiter({ limit: 1, windowMs: 60_000, maxKeys: 10 });
    for (let i = 0; i < 50; i++) l.hit(`k${i}`);
    expect(l.hit("victim").allowed).toBe(true);
    expect(l.hit("victim").allowed).toBe(false);
  });
});

describe("clientIpKey", () => {
  test("normalises IPv4-mapped IPv6 and groups IPv6 by /64", () => {
    expect(clientIpKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(clientIpKey("203.0.113.7")).toBe("203.0.113.7");
    expect(clientIpKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(clientIpKey("2001:0db8:0001:0002::1"));
    expect(clientIpKey("2001:db8:1:2::1")).not.toBe(clientIpKey("2001:db8:1:3::1"));
    expect(clientIpKey(undefined)).toBe("unknown");
    expect(clientIpKey("")).toBe("unknown");
  });
});

describe("rateLimit middleware", () => {
  const servers: Server[] = [];
  async function start(hops: number, limit = 2): Promise<{ base: string; clock: { now: Date } }> {
    const clock = { now: T0 };
    const l = makeRateLimiter({ limit, windowMs: 60_000, clock: () => clock.now });
    const router = Router();
    router.post("/x", rateLimit(l, (req) => clientIpKey(req.ip)), (_req, res) => void res.json({ ok: true }));
    router.post("/device", rateLimit(l, (req) => (typeof req.body?.deviceId === "string" ? req.body.deviceId : null)), (_req, res) => void res.json({ ok: true }));
    const app = createApp({ corsOrigins: [], nodeEnv: "test", routes: router, trustProxyHops: hops });
    const listening = Promise.withResolvers<void>();
    const server = app.listen(0, () => listening.resolve());
    await listening.promise;
    servers.push(server);
    const addr = server.address();
    return { base: `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`, clock };
  }
  beforeAll(() => setupLogger("silent"));
  afterAll(() => servers.forEach((s) => s.close()));
  const post = (base: string, path: string, headers: Record<string, string> = {}, body: unknown = {}) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  test("429 with Retry-After and the standard error body", async () => {
    const { base, clock } = await start(0);
    expect((await post(base, "/x")).status).toBe(200);
    expect((await post(base, "/x")).status).toBe(200);
    const res = await post(base, "/x");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("TOO_MANY_REQUESTS");
    clock.now = new Date(T0.getTime() + 60_000);
    expect((await post(base, "/x")).status).toBe(200);
  });

  test("X-Forwarded-For is ignored when no proxy is trusted (hops = 0)", async () => {
    const { base } = await start(0);
    for (let i = 0; i < 2; i++) expect((await post(base, "/x", { "x-forwarded-for": `10.0.0.${i}` })).status).toBe(200);
    expect((await post(base, "/x", { "x-forwarded-for": "10.0.0.99" })).status).toBe(429);
    expect((await post(base, "/x", { "x-forwarded-for": "203.0.113.5, 10.0.0.77" })).status).toBe(429);
  });

  test("with one trusted proxy only the entry it appended counts, not what the client sent", async () => {
    const { base } = await start(1);
    // The client prepends fake addresses; the proxy appends the real one (198.51.100.1).
    expect((await post(base, "/x", { "x-forwarded-for": "1.1.1.1, 198.51.100.1" })).status).toBe(200);
    expect((await post(base, "/x", { "x-forwarded-for": "2.2.2.2, 198.51.100.1" })).status).toBe(200);
    expect((await post(base, "/x", { "x-forwarded-for": "3.3.3.3, 198.51.100.1" })).status).toBe(429);
    // A different real client is a different bucket.
    expect((await post(base, "/x", { "x-forwarded-for": "3.3.3.3, 198.51.100.2" })).status).toBe(200);
  });

  test("a null key skips the limiter", async () => {
    const { base } = await start(0, 1);
    for (let i = 0; i < 5; i++) expect((await post(base, "/device", {}, {})).status).toBe(200);
    expect((await post(base, "/device", {}, { deviceId: "d1" })).status).toBe(200);
    expect((await post(base, "/device", {}, { deviceId: "d1" })).status).toBe(429);
  });
});
