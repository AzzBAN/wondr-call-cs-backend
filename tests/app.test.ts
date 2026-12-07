import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { z } from "zod";
import { createApp } from "../src/app";
import type { Config } from "../src/config";
import { ok, validateRequest } from "../src/controllers/http";
import { DomainError } from "../src/entities/domain-error";
import { makeCallback } from "../src/routes/make-callback";
import { notFound, upstreamError } from "../src/shared/app-error";
import { setupLogger } from "../src/shared/logger";

class TestRuleBroken extends DomainError {
  readonly code = "TEST_RULE_BROKEN";
}

// Response bodies in tests are checked loosely.
const json = async (res: Response): Promise<any> => res.json();

// Test-only routes, mounted before the 404 + error handlers.
function testRouter(): Router {
  const router = Router();
  router.get("/app-error", () => {
    throw notFound("Call not found");
  });
  router.get("/domain-error", () => {
    throw new TestRuleBroken("Rule broken");
  });
  router.get("/ora-unique", () => {
    throw Object.assign(new Error("ORA-00001: unique constraint violated"), { code: "ORA-00001" });
  });
  router.get("/boom", () => {
    throw new Error("secret internal detail");
  });
  router.get("/upstream", () => {
    throw upstreamError("Core banking is unavailable", { cause: new TypeError("fetch failed") });
  });
  // A controller that validates its body, as real controllers do.
  const EchoBody = z.object({ name: z.string().min(1) });
  router.post(
    "/echo",
    makeCallback(async (req) => ok(validateRequest(req, { body: EchoBody }).body)),
  );
  return router;
}

const servers: Server[] = [];

async function listen(nodeEnv: Config["nodeEnv"]): Promise<string> {
  const app = createApp({
    corsOrigins: ["http://allowed.test"],
    nodeEnv,
    routes: Router().use("/t", testRouter()),
  });
  const listening = Promise.withResolvers<void>();
  const server = app.listen(0, () => listening.resolve());
  await listening.promise;
  servers.push(server);
  const addr = server.address();
  return `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
}

let base = "";
const devBases = { development: "", staging: "" };

beforeAll(async () => {
  setupLogger("silent");
  base = await listen("test");
  devBases.development = await listen("development");
  devBases.staging = await listen("staging");
});

afterAll(() => {
  for (const s of servers) s.close();
});

describe("foundation", () => {
  test("GET /health returns the success shape with server_time", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({ success: true, data: { status: "ok" }, server_time: expect.any(String) });
    expect(new Date(body.server_time).toISOString()).toBe(body.server_time);
  });

  test("unknown route returns 404 JSON", async () => {
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    const body = await json(res);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("NOT_FOUND");
  });

  test("CORS headers are sent for allowed origins", async () => {
    const res = await fetch(`${base}/health`, { headers: { Origin: "http://allowed.test" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://allowed.test");
  });

  test("AppError maps to its status and code; no server_message outside development/staging", async () => {
    const res = await fetch(`${base}/t/app-error`);
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({
      success: false,
      error: { code: "NOT_FOUND", message: "Call not found" },
      server_time: expect.any(String),
    });
  });

  test("DomainError maps to 409", async () => {
    const res = await fetch(`${base}/t/domain-error`);
    expect(res.status).toBe(409);
    expect((await json(res)).error.code).toBe("TEST_RULE_BROKEN");
  });

  test("ORA-00001 maps to 409 without leaking the ORA message", async () => {
    const res = await fetch(`${base}/t/ora-unique`);
    expect(res.status).toBe(409);
    expect(JSON.stringify(await json(res))).not.toContain("ORA-");
  });

  test("unexpected errors return a generic 500", async () => {
    const res = await fetch(`${base}/t/boom`);
    expect(res.status).toBe(500);
    expect(JSON.stringify(await json(res))).not.toContain("secret internal detail");
  });

  test("validate() rejects bad bodies with 400 and passes good ones", async () => {
    const bad = await fetch(`${base}/t/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "" }),
    });
    expect(bad.status).toBe(400);
    expect((await json(bad)).error.code).toBe("VALIDATION_ERROR");

    const good = await fetch(`${base}/t/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Nadia", extra: "stripped" }),
    });
    expect(good.status).toBe(200);
    expect((await json(good)).data).toEqual({ name: "Nadia" });
  });

  test("malformed JSON returns 400 BAD_REQUEST", async () => {
    const res = await fetch(`${base}/t/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe("BAD_REQUEST");
  });

  test("oversized body returns 413 PAYLOAD_TOO_LARGE", async () => {
    const res = await fetch(`${base}/t/echo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "x".repeat(200_000) }),
    });
    expect(res.status).toBe(413);
    expect((await json(res)).error.code).toBe("PAYLOAD_TOO_LARGE");
  });
});

describe("createApp options", () => {
  test("production is allowed now that every route sits behind real policies", () => {
    expect(() => createApp({ corsOrigins: [], nodeEnv: "production", routes: Router() })).not.toThrow();
  });

  test("proxy headers are not trusted unless hops are configured", () => {
    const trust = (hops?: number) => createApp({ corsOrigins: [], nodeEnv: "test", routes: Router(), trustProxyHops: hops }).get("trust proxy");
    expect(trust()).toBe(false);
    expect(trust(0)).toBe(false);
    expect(trust(2)).toBe(2);
  });
});

describe.each(["development", "staging"] as const)("server_message in %s", (env) => {
  test("unexpected errors keep the generic error but expose the internal message", async () => {
    const res = await fetch(`${devBases[env]}/t/boom`);
    expect(res.status).toBe(500);
    const body = await json(res);
    expect(body.error).toEqual({ code: "INTERNAL_ERROR", message: "Internal server error" });
    expect(body.server_message).toBe("Error: secret internal detail");
    expect(body.server_time).toEqual(expect.any(String));
  });

  test("AppError causes are chained", async () => {
    const body = await json(await fetch(`${devBases[env]}/t/upstream`));
    expect(body.error.code).toBe("UPSTREAM_ERROR");
    expect(body.server_message).toBe("AppError: Core banking is unavailable ← TypeError: fetch failed");
  });

  test("ORA messages appear only in server_message", async () => {
    const body = await json(await fetch(`${devBases[env]}/t/ora-unique`));
    expect(body.error).toEqual({ code: "CONFLICT", message: "Resource already exists or is still active" });
    expect(body.server_message).toContain("ORA-00001");
  });
});
