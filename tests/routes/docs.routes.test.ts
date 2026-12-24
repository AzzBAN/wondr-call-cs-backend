import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Router } from "express";
import { createApp } from "../../src/app";
import { makeAuthRoutes } from "../../src/routes/auth.routes";
import { makeCallRoutes } from "../../src/routes/call.routes";
import { makeCustomerRoutes } from "../../src/routes/customer.routes";
import { makeDashboardRoutes } from "../../src/routes/dashboard.routes";
import { makeInternalRoutes } from "../../src/routes/internal.routes";
import { makeMeRoutes } from "../../src/routes/me.routes";
import { makeTurnRoutes } from "../../src/routes/realtime.routes";
import { makeCallRecordingRoutes, makeRecordingRoutes } from "../../src/routes/recording.routes";
import { makeStaffRoutes } from "../../src/routes/staff.routes";
import { makeGuestTicketRoutes, makeTicketRoutes } from "../../src/routes/ticket.routes";

const OPENAPI_PATH = resolve(import.meta.dir, "../../docs/openapi.yaml");

function resolveJsonPointer(root: Record<string, unknown>, pointer: string): unknown {
  if (!pointer.startsWith("#/")) return undefined;
  let cur: unknown = root;
  for (const raw of pointer.slice(2).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur === null || typeof cur !== "object" || !(key in (cur as Record<string, unknown>))) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function collectRefs(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out);
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string") out.push(v);
      else collectRefs(v, out);
    }
  }
  return out;
}

/** Extracts `"METHOD /path"` pairs from an Express 5 router tree without touching the DB. */
function collectExpressRoutes(router: any, prefix = ""): string[] {
  const results: string[] = [];
  const stack = router?.stack ?? [];
  for (const layer of stack) {
    if (layer.route?.path) {
      const fullPath = (prefix + layer.route.path).replace(/\/+/g, "/").replace(/\/$/, "") || "/";
      const normalized = fullPath.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
      for (const [method, enabled] of Object.entries(layer.route.methods ?? {})) {
        if (enabled) results.push(`${method.toUpperCase()} ${normalized}`);
      }
    } else if (layer.handle?.stack) {
      // Mounted sub-router: recover mount path from Express 5 layer.matchers or regexp.
      const subPrefix = layer.__mountPrefix ?? "";
      results.push(...collectExpressRoutes(layer.handle, prefix + subPrefix));
    }
  }
  return results;
}

describe("OpenAPI spec & Swagger UI (/docs)", () => {
  test("docs/openapi.yaml is valid OpenAPI 3.0.3 with no broken $refs", () => {
    const raw = readFileSync(OPENAPI_PATH, "utf8");
    const doc = Bun.YAML.parse(raw) as Record<string, any>;

    expect(doc.openapi).toBe("3.0.3");
    expect(doc.info?.title).toBeTruthy();
    expect(doc.paths && typeof doc.paths).toBe("object");

    const refs = collectRefs(doc);
    expect(refs.length).toBeGreaterThan(50);
    const broken = refs.filter((r) => resolveJsonPointer(doc, r) === undefined);
    expect(broken).toEqual([]);
  });

  test("docs/openapi.yaml matches every API & health route (100% parity)", () => {
    const raw = readFileSync(OPENAPI_PATH, "utf8");
    const doc = Bun.YAML.parse(raw) as Record<string, any>;

    const specRoutes = new Set<string>();
    for (const [path, ops] of Object.entries(doc.paths as Record<string, Record<string, unknown>>)) {
      for (const method of Object.keys(ops)) {
        if (["get", "post", "put", "patch", "delete", "head", "options"].includes(method)) {
          specRoutes.add(`${method.toUpperCase()} ${path}`);
        }
      }
    }

    // Build all real routers with stub handlers/policies (no DB connection required).
    const noop = async () => ({ statusCode: 200, body: {} });
    const noopStream = async () => ({ close() {} });
    const pass = (_req: any, _res: any, next: any) => next();
    const stubController = new Proxy({}, { get: (_t, prop) => (prop === "openStream" ? noopStream : noop) }) as any;
    const stubPolicies = {
      requireStaff: () => pass,
      requireCaller: pass,
      requireCallParticipant: pass,
      requireCustomer: pass,
      requireSfu: pass,
      requireRecordingToken: pass,
      limitStaffLogin: [pass],
      limitStaffRefresh: [pass],
      limitStaffLogout: [pass],
      limitGuestSession: [pass],
      limitTicketLookup: [pass],
      limitLocationShare: [pass],
    } as any;

    const mounted: Array<[string, Router]> = [
      ["/api", makeAuthRoutes({ controller: stubController, policies: stubPolicies })],
      ["/api/customers", makeCustomerRoutes({ controller: stubController, policies: stubPolicies })],
      ["/api/calls", makeCallRoutes({ controller: stubController, realtimeController: stubController, ticketController: stubController, policies: stubPolicies })],
      ["/api/calls", makeCallRecordingRoutes({ controller: stubController, policies: stubPolicies })],
      ["/api/recordings", makeRecordingRoutes({ controller: stubController, policies: stubPolicies })],
      ["/internal/sfu/recordings", makeInternalRoutes({ controller: stubController, policies: stubPolicies, maxBytes: 1024 })],
      ["/api/me", makeMeRoutes({ controller: stubController, ticketController: stubController, policies: stubPolicies })],
      ["/api/staff", makeStaffRoutes({ controller: stubController, callController: stubController, performanceController: stubController, policies: stubPolicies })],
      ["/api/turn-credentials", makeTurnRoutes({ controller: stubController, policies: stubPolicies })],
      ["/api/tickets", makeTicketRoutes({ controller: stubController, policies: stubPolicies })],
      ["/api/guest/tickets", makeGuestTicketRoutes({ controller: stubController, policies: stubPolicies })],
      ["/api/dashboard", makeDashboardRoutes({ controller: stubController, performanceController: stubController, policies: stubPolicies })],
    ];

    const appRoutes = new Set<string>(["GET /health", "GET /health/db"]);
    for (const [prefix, router] of mounted) {
      for (const r of collectExpressRoutes(router, prefix)) appRoutes.add(r);
    }

    const missingInSpec = [...appRoutes].filter((r) => !specRoutes.has(r)).sort();
    const extraInSpec = [...specRoutes].filter((r) => !appRoutes.has(r)).sort();
    expect(missingInSpec).toEqual([]);
    expect(extraInSpec).toEqual([]);
    expect(specRoutes.size).toBe(66);
  });

  test("serves Swagger UI, OpenAPI YAML, and static assets outside production", async () => {
    const app = createApp({ corsOrigins: [], nodeEnv: "development", routes: Router() });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolveListen) => {
      const s = app.listen(0, "127.0.0.1", () => resolveListen(s));
    });
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const htmlRes = await fetch(`${base}/docs`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      const html = await htmlRes.text();
      expect(html).toContain("SwaggerUIBundle");
      expect(html).toContain("/docs/openapi.yaml");

      const yamlRes = await fetch(`${base}/docs/openapi.yaml`);
      expect(yamlRes.status).toBe(200);
      expect(yamlRes.headers.get("content-type")).toContain("application/yaml");
      const yamlText = await yamlRes.text();
      expect(yamlText).toContain("openapi: 3.0.3");

      const assetRes = await fetch(`${base}/docs/assets/swagger-ui-bundle.js`);
      expect(assetRes.status).toBe(200);
      await assetRes.body?.cancel();
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  test("hides /docs in production", async () => {
    const app = createApp({ corsOrigins: [], nodeEnv: "production", routes: Router() });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolveListen) => {
      const s = app.listen(0, "127.0.0.1", () => resolveListen(s));
    });
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const htmlRes = await fetch(`${base}/docs`);
      expect(htmlRes.status).toBe(404);
      const yamlRes = await fetch(`${base}/docs/openapi.yaml`);
      expect(yamlRes.status).toBe(404);
      await htmlRes.body?.cancel();
      await yamlRes.body?.cancel();
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
