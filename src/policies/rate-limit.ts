import { isIPv6 } from "node:net";
import type { RequestHandler } from "express";
import { tooManyRequests } from "../shared/app-error";

/** Result of counting one request: when refused, how many seconds until the window ends. */
export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSec: number };

export interface RateLimiter {
  /** Counts one request for `key` and says whether it may proceed. */
  hit(key: string): RateLimitResult;
  /** Number of keys currently tracked (for tests and metrics). */
  readonly size: number;
}

export type RateLimiterOptions = {
  /** Requests allowed per key per window. */
  limit: number;
  windowMs: number;
  /** Hard cap on tracked keys, so attacker-chosen keys (device ids, spoofed addresses) cannot grow memory. */
  maxKeys?: number;
  clock: () => Date;
};

const DEFAULT_MAX_KEYS = 10_000;

/**
 * Fixed window per key, in memory (one backend process, PRD stage 1). One limiter per route, so keys
 * never mix between routes.
 *
 * Every window lasts `windowMs` from the key's first request, so the Map's insertion order is also its
 * expiry order: expired keys are dropped from the front in O(expired). If the table is still full of live
 * keys, the oldest one is evicted (its counter resets) rather than refusing to count the new one, so a
 * flood of fake keys can neither exhaust memory nor switch the limiter off.
 */
export function makeRateLimiter({ limit, windowMs, maxKeys = DEFAULT_MAX_KEYS, clock }: RateLimiterOptions): RateLimiter {
  const windows = new Map<string, { count: number; resetAt: number }>();

  function dropExpired(now: number): void {
    for (const [key, w] of windows) {
      if (w.resetAt > now) break;
      windows.delete(key);
    }
  }

  return {
    hit(key) {
      const now = clock().getTime();
      dropExpired(now);

      const current = windows.get(key);
      if (current) {
        if (current.count >= limit) return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
        current.count++;
        return { allowed: true };
      }

      if (windows.size >= maxKeys) {
        const oldest = windows.keys().next();
        if (!oldest.done) windows.delete(oldest.value);
      }
      windows.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true };
    },
    get size() {
      return windows.size;
    },
  };
}

/**
 * Express middleware: counts the request under `keyOf(req)` and answers 429 with `Retry-After` when the
 * limit is used up. A null key (nothing to count by, e.g. no device id in the body) skips this limiter;
 * the request is still validated and limited by its other limiters downstream.
 */
export function rateLimit(limiter: RateLimiter, keyOf: (req: Parameters<RequestHandler>[0]) => string | null): RequestHandler {
  return (req, res, next) => {
    const key = keyOf(req);
    if (key === null) return next();
    const result = limiter.hit(key);
    if (result.allowed) return next();
    res.setHeader("Retry-After", String(result.retryAfterSec));
    throw tooManyRequests("Too many requests, try again later");
  };
}

/**
 * The key to count an address under. Pass `req.ip`: it is the socket address unless the app trusts
 * proxy hops (`trust proxy`, set from `config.trustProxyHops`), so a spoofed X-Forwarded-For is
 * ignored when no proxy is configured. IPv4-mapped IPv6 is unwrapped; an IPv6 client is counted by
 * its /64, because one subscriber controls a whole /64 and could otherwise rotate addresses.
 */
export function clientIpKey(ip: string | undefined): string {
  if (!ip) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped?.[1]) return mapped[1];
  if (!isIPv6(ip)) return ip;
  return expandIPv6(ip).slice(0, 4).join(":");
}

function expandIPv6(ip: string): string[] {
  const [head = "", tail] = ip.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(zeros).fill("0"), ...right].map((g) => g.toLowerCase().replace(/^0+(?=.)/, ""));
}
