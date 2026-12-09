import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { makeTicketController, type TicketController } from "../../src/controllers/ticket.controller";
import type { TicketStatus } from "../../src/entities/ticket/ticket.entity";
import { makeCallback } from "../../src/routes/make-callback";
import { makeGuestTicketRoutes, makeTicketRoutes } from "../../src/routes/ticket.routes";
import { notFound } from "../../src/shared/app-error";
import { setupLogger } from "../../src/shared/logger";
import type {
  CustomerTicket,
  CustomerTicketDetail,
  StaffTicketDetail,
  StaffTicketSummary,
  TicketUseCases,
} from "../../src/use-cases/ticket.use-cases";
import { makeAuthKit, TEST_RATE_LIMITS } from "../policies/auth-fakes";
import { listen, send } from "./test-server";

const T0 = new Date("2026-12-07T08:00:00Z");
const T1 = new Date("2026-12-07T09:00:00Z");
const DUE = new Date("2026-12-10T08:00:00Z");

const STAFF_SUMMARY: StaffTicketSummary = {
  ticketNumber: "TKT-20261207-0001",
  subject: "Transfer gagal",
  category: "TRANSACTION_DISPUTE",
  priority: "HIGH",
  status: "IN_PROGRESS",
  callUuid: "SIM-CALL-03",
  customer: { cif: "SIM-CIF-01", fullName: "Nadia" },
  contactPhone: "+6281211112222",
  createdBy: 1,
  assignedTo: { id: 1, fullName: "Agent One" },
  resolutionNotes: null,
  slaDueAt: DUE,
  overdue: false,
  resolvedAt: null,
  createdAt: T0,
  updatedAt: T1,
};

const STAFF_DETAIL: StaffTicketDetail = {
  ...STAFF_SUMMARY,
  description: "Internal description of the issue",
  events: [
    {
      type: "CREATED",
      fromStatus: null,
      toStatus: "CREATED",
      actorType: "AGENT",
      actorId: 1,
      actorName: "Agent One",
      isPublic: true,
      message: null,
      occurredAt: T0,
    },
    {
      type: "INTERNAL_NOTE",
      fromStatus: null,
      toStatus: null,
      actorType: "AGENT",
      actorId: 1,
      actorName: "Agent One",
      isPublic: false,
      message: "Secret internal note",
      occurredAt: T1,
    },
  ],
};

function makeCustomerTicket(status: TicketStatus, overrides: Partial<CustomerTicket> = {}): CustomerTicket {
  return {
    ticketNumber: `TKT-20261207-${status}`,
    subject: "Transfer gagal",
    category: "TRANSACTION_DISPUTE",
    status,
    slaDueAt: status === "CREATED" || status === "IN_PROGRESS" ? DUE : null,
    resolutionNotes: status === "COMPLETED" ? "Dana sudah dikembalikan" : null,
    createdAt: T0,
    updatedAt: T1,
    ...overrides,
  };
}

const CUSTOMER_DETAIL: CustomerTicketDetail = {
  ...makeCustomerTicket("WAITING_CUSTOMER", { ticketNumber: "TKT-20261207-0001" }),
  events: [
    { type: "CREATED", status: "CREATED", message: null, occurredAt: T0, fromBank: true },
    { type: "STATUS_CHANGED", status: "WAITING_CUSTOMER", message: "Mohon kirim bukti transfer", occurredAt: T1, fromBank: true },
  ],
};

const GUEST_DETAIL: CustomerTicketDetail = {
  ...makeCustomerTicket("IN_PROGRESS", { ticketNumber: "TKT-20261207-0001" }),
  events: [{ type: "CREATED", status: "CREATED", message: null, occurredAt: T0, fromBank: true }],
};

const seen: unknown[][] = [];
const record =
  <T>(name: string, result: T) =>
  async (...args: unknown[]) => {
    seen.push([name, ...args]);
    return result;
  };

let myTicketItems: CustomerTicket[] = [makeCustomerTicket("CREATED")];

const fakeUseCases: Pick<TicketUseCases, keyof TicketController> = {
  createTicket: record("createTicket", STAFF_DETAIL),
  listTickets: record("listTickets", { items: [STAFF_SUMMARY], page: 1, pageSize: 20, total: 1 }),
  async getTicket(input) {
    seen.push(["getTicket", input]);
    if (input.ticketNumber === "MISSING") throw notFound("Ticket not found");
    return STAFF_DETAIL;
  },
  updateTicket: record("updateTicket", STAFF_DETAIL),
  addTicketNote: record("addTicketNote", STAFF_DETAIL),
  async listMyTickets(input) {
    seen.push(["listMyTickets", input]);
    return { items: myTicketItems, page: input.page, pageSize: input.pageSize, total: myTicketItems.length };
  },
  async getMyTicket(input) {
    seen.push(["getMyTicket", input]);
    if (input.ticketNumber === "MISSING") throw notFound("Ticket not found");
    return CUSTOMER_DETAIL;
  },
  replyToTicket: record("replyToTicket", {
    ...CUSTOMER_DETAIL,
    status: "IN_PROGRESS",
    slaDueAt: DUE,
    events: [...CUSTOMER_DETAIL.events, { type: "CUSTOMER_REPLY", status: null, message: "Sudah dikirim", occurredAt: T1, fromBank: false }],
  }),
  async lookupGuestTicket(input) {
    seen.push(["lookupGuestTicket", input]);
    if (input.ticketNumber === "MISSING") throw notFound("Ticket not found");
    return GUEST_DETAIL;
  },
  requestCallback: record("requestCallback", {
    ...makeCustomerTicket("CREATED", { ticketNumber: "TKT-20261207-0009", subject: "Permintaan dihubungi kembali" }),
    events: [{ type: "CREATED", status: "CREATED", message: null, occurredAt: T0, fromBank: false }],
  }),
};

const kit = makeAuthKit({ ...TEST_RATE_LIMITS, ticketLookupPerIp: 4, ticketLookupPerTicket: 2 });
type Actor = "none" | "agent" | "supervisor" | "admin" | "guest" | "caller-call-token" | "agent-call-token" | "customer";
const actors: Partial<Record<Actor, string>> = {};
let agentId = 0;
let supervisorId = 0;
let guestCallUuid = "";

let server: Server;
let base = "";

async function req(method: string, path: string, opts: { as?: Actor; body?: unknown; headers?: Record<string, string> } = {}) {
  return send(base, method, path, { token: actors[opts.as ?? "none"], body: opts.body, headers: opts.headers });
}

beforeAll(async () => {
  setupLogger("silent");
  const agent = await kit.addStaff("AGENT");
  agentId = agent.id;
  actors.agent = agent.token;
  const sup = await kit.addStaff("SUPERVISOR");
  supervisorId = sup.id;
  actors.supervisor = sup.token;
  actors.admin = (await kit.addStaff("ADMIN")).token;
  const guest = await kit.authUseCases.startGuestSession({ deviceId: "dev-2", guestName: "Budi", guestPhone: null });
  actors.guest = guest.token;
  guestCallUuid = guest.callUuid;
  actors["caller-call-token"] = (await kit.tokens.issueCallToken({ callUuid: "SIM-CALL-03", role: "CALLER", deviceId: "dev-2", staffId: null })).token;
  actors["agent-call-token"] = (await kit.tokens.issueCallToken({ callUuid: "SIM-CALL-03", role: "AGENT", deviceId: `staff-${agentId}`, staffId: agentId })).token;
  actors.customer = kit.wondr.tokenFor({ type: "AUTHENTICATED", cif: "SIM-CIF-01", wondrUserId: "u-1", fullName: "Nadia", phone: "0812", deviceId: "dev-1" });

  const controller = makeTicketController(fakeUseCases);
  const routes = Router();
  routes.use("/api/tickets", makeTicketRoutes({ controller, policies: kit.policies }));
  routes.use("/api/guest/tickets", makeGuestTicketRoutes({ controller, policies: kit.policies }));
  // Customer self-service and caller callback routes wired the same way as me.routes.ts and call.routes.ts.
  const me = Router();
  me.get("/tickets", kit.policies.requireCustomer, makeCallback(controller.listMyTickets));
  me.get("/tickets/:ticketNo", kit.policies.requireCustomer, makeCallback(controller.getMyTicket));
  me.post("/tickets/:ticketNo/reply", kit.policies.requireCustomer, makeCallback(controller.replyToTicket));
  routes.use("/api/me", me);
  const calls = Router();
  calls.post("/:uuid/callback", kit.policies.requireCaller, makeCallback(controller.requestCallback));
  routes.use("/api/calls", calls);

  ({ base, server } = await listen(routes, { trustProxyHops: 1 }));
});

afterAll(() => server?.close());

describe("staff ticket routes (/api/tickets)", () => {
  test("POST /api/tickets creates a ticket for AGENT and SUPERVISOR (201) with ISO dates; ADMIN gets 403 and callers/anonymous get 401", async () => {
    const payload = { callUuid: "SIM-CALL-03", category: "TRANSACTION_DISPUTE", priority: "HIGH", subject: " Transfer gagal ", description: " Dana belum masuk " };
    const res = await req("POST", "/api/tickets", { as: "agent", body: payload });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      ticketNumber: "TKT-20261207-0001",
      description: "Internal description of the issue",
      slaDueAt: DUE.toISOString(),
      createdAt: T0.toISOString(),
      updatedAt: T1.toISOString(),
      resolvedAt: null,
      overdue: false,
    });
    expect(res.body.data?.events).toEqual([
      { type: "CREATED", fromStatus: null, toStatus: "CREATED", actorType: "AGENT", actorId: 1, actorName: "Agent One", isPublic: true, message: null, occurredAt: T0.toISOString() },
      { type: "INTERNAL_NOTE", fromStatus: null, toStatus: null, actorType: "AGENT", actorId: 1, actorName: "Agent One", isPublic: false, message: "Secret internal note", occurredAt: T1.toISOString() },
    ]);
    expect(seen.at(-1)).toEqual([
      "createTicket",
      { actor: { staffId: agentId, role: "AGENT" }, callUuid: "SIM-CALL-03", category: "TRANSACTION_DISPUTE", priority: "HIGH", subject: "Transfer gagal", description: "Dana belum masuk" },
    ]);

    expect((await req("POST", "/api/tickets", { as: "supervisor", body: payload })).status).toBe(201);
    expect(seen.at(-1)).toMatchObject(["createTicket", { actor: { staffId: supervisorId, role: "SUPERVISOR" } }]);

    expect((await req("POST", "/api/tickets", { as: "agent", body: { ...payload, contactPhone: " 0812-7777-8888 " } })).status).toBe(201);
    expect(seen.at(-1)).toMatchObject(["createTicket", { contactPhone: "0812-7777-8888" }]);
    expect((await req("POST", "/api/tickets", { as: "agent", body: { ...payload, contactPhone: "0".repeat(21) } })).status).toBe(400);

    // ADMIN is read-only (403); non-staff get 401.
    expect((await req("POST", "/api/tickets", { as: "admin", body: payload })).status).toBe(403);
    expect((await req("POST", "/api/tickets", { as: "customer", body: payload })).status).toBe(401);
    expect((await req("POST", "/api/tickets", { body: payload })).status).toBe(401);

    // Validation errors -> 400.
    expect((await req("POST", "/api/tickets", { as: "agent", body: { callUuid: "SIM-CALL-03", subject: "", description: "ok" } })).status).toBe(400);
    expect((await req("POST", "/api/tickets", { as: "agent", body: { callUuid: "SIM-CALL-03", category: "NOPE", subject: "s", description: "d" } })).status).toBe(400);
  });

  test("GET /api/tickets parses single and repeated status, assignedTo=me or id, booleans, and allows AGENT/SUPERVISOR/ADMIN", async () => {
    // Repeated status + assignedTo=me + booleans + filters.
    const res = await req(
      "GET",
      "/api/tickets?status=CREATED&status=IN_PROGRESS&category=LOGIN_ISSUE&priority=URGENT&assignedTo=me&unassigned=false&overdue=true&dueWithinHours=24&cif=CIF-1&callUuid=SIM-CALL-03&q=transfer&page=2&pageSize=10",
      { as: "agent" },
    );
    expect(res.status).toBe(200);
    expect(seen.at(-1)).toEqual([
      "listTickets",
      {
        q: "transfer",
        statuses: ["CREATED", "IN_PROGRESS"],
        category: "LOGIN_ISSUE",
        priority: "URGENT",
        assignedTo: agentId,
        unassigned: false,
        overdue: true,
        dueWithinHours: 24,
        cif: "CIF-1",
        callUuid: "SIM-CALL-03",
        page: 2,
        pageSize: 10,
      },
    ]);
    expect(res.body.data?.items?.[0]).toMatchObject({ ticketNumber: "TKT-20261207-0001", slaDueAt: DUE.toISOString(), overdue: false });

    // Single status + numeric assignedTo + ADMIN read access.
    expect((await req("GET", "/api/tickets?status=WAITING_CUSTOMER&assignedTo=7&unassigned=true", { as: "admin" })).status).toBe(200);
    expect(seen.at(-1)).toMatchObject(["listTickets", { statuses: ["WAITING_CUSTOMER"], assignedTo: 7, unassigned: true, overdue: false }]);

    // Omitted status defaults to [].
    expect((await req("GET", "/api/tickets", { as: "supervisor" })).status).toBe(200);
    expect(seen.at(-1)).toMatchObject(["listTickets", { statuses: [], assignedTo: null, unassigned: false, overdue: false, page: 1, pageSize: 20 }]);

    // Invalid query params -> 400.
    expect((await req("GET", "/api/tickets?status=NOPE", { as: "agent" })).status).toBe(400);
    expect((await req("GET", "/api/tickets?status=CREATED&status=NOPE", { as: "agent" })).status).toBe(400);
    expect((await req("GET", "/api/tickets?assignedTo=nobody", { as: "agent" })).status).toBe(400);
    expect((await req("GET", "/api/tickets?overdue=yes", { as: "agent" })).status).toBe(400);
    expect((await req("GET", "/api/tickets?dueWithinHours=0", { as: "agent" })).status).toBe(400);
  });

  test("GET /api/tickets/:ticketNo allows all staff roles and propagates 404", async () => {
    for (const as of ["agent", "supervisor", "admin"] as const) {
      const res = await req("GET", "/api/tickets/TKT-20261207-0001", { as });
      expect(res.status).toBe(200);
      expect(res.body.data?.description).toBe("Internal description of the issue");
    }
    expect((await req("GET", "/api/tickets/MISSING", { as: "admin" })).status).toBe(404);
    expect((await req("GET", "/api/tickets/TKT-20261207-0001")).status).toBe(401);
  });

  test("PATCH /api/tickets/:ticketNo allows AGENT and SUPERVISOR, refuses ADMIN with 403, validates body", async () => {
    const res = await req("PATCH", "/api/tickets/TKT-20261207-0001", {
      as: "supervisor",
      body: { status: "COMPLETED", assignedTo: 2, priority: "LOW", resolutionNotes: " Selesai " },
    });
    expect(res.status).toBe(200);
    expect(seen.at(-1)).toEqual([
      "updateTicket",
      { actor: { staffId: supervisorId, role: "SUPERVISOR" }, ticketNumber: "TKT-20261207-0001", status: "COMPLETED", assignedTo: 2, priority: "LOW", resolutionNotes: "Selesai" },
    ]);

    expect((await req("PATCH", "/api/tickets/TKT-20261207-0001", { as: "agent", body: { status: "IN_PROGRESS" } })).status).toBe(200);
    expect((await req("PATCH", "/api/tickets/TKT-20261207-0001", { as: "admin", body: { priority: "URGENT" } })).status).toBe(403);
    expect((await req("PATCH", "/api/tickets/TKT-20261207-0001", { as: "agent", body: { assignedTo: -1 } })).status).toBe(400);
  });

  test("POST /api/tickets/:ticketNo/notes allows AGENT and SUPERVISOR, refuses ADMIN with 403, validates body", async () => {
    const res = await req("POST", "/api/tickets/TKT-20261207-0001/notes", { as: "agent", body: { message: " Cek mutasi ", isPublic: false } });
    expect(res.status).toBe(200);
    expect(seen.at(-1)).toEqual([
      "addTicketNote",
      { actor: { staffId: agentId, role: "AGENT" }, ticketNumber: "TKT-20261207-0001", message: "Cek mutasi", isPublic: false },
    ]);

    expect((await req("POST", "/api/tickets/TKT-20261207-0001/notes", { as: "supervisor", body: { message: "Info", isPublic: true } })).status).toBe(200);
    expect((await req("POST", "/api/tickets/TKT-20261207-0001/notes", { as: "admin", body: { message: "Info", isPublic: true } })).status).toBe(403);
    expect((await req("POST", "/api/tickets/TKT-20261207-0001/notes", { as: "agent", body: { message: "Info" } })).status).toBe(400);
    expect((await req("POST", "/api/tickets/TKT-20261207-0001/notes", { as: "agent", body: { message: "   ", isPublic: true } })).status).toBe(400);
  });
});

describe("customer ticket routes (/api/me/tickets)", () => {
  test("GET /api/me/tickets maps all 5 statuses to stage/stageLabel/needsAction and never leaks staff fields", async () => {
    myTicketItems = [
      makeCustomerTicket("CREATED"),
      makeCustomerTicket("IN_PROGRESS"),
      makeCustomerTicket("WAITING_CUSTOMER"),
      makeCustomerTicket("COMPLETED"),
      makeCustomerTicket("CANCELLED"),
    ];
    const res = await req("GET", "/api/me/tickets?page=1&pageSize=10&cif=CIF-OTHER", { as: "customer" });
    expect(res.status).toBe(200);
    expect(seen.at(-1)).toEqual(["listMyTickets", { cif: "SIM-CIF-01", page: 1, pageSize: 10 }]);

    const items = res.body.data?.items ?? [];
    expect(items.map((x) => [x.status, x.stage, x.stageLabel, x.needsAction, x.slaDueAt !== null])).toEqual([
      ["CREATED", 1, "Dibuat", false, true],
      ["IN_PROGRESS", 2, "Diproses", false, true],
      ["WAITING_CUSTOMER", 2, "Diproses", true, false],
      ["COMPLETED", 3, "Selesai", false, false],
      ["CANCELLED", 3, "Dibatalkan", false, false],
    ]);

    const json = JSON.stringify(res.body);
    for (const secret of ["description", "assignedTo", "createdBy", "contactPhone", "actorName"]) {
      expect(json).not.toContain(secret);
    }
  });

  test("GET /api/me/tickets/:ticketNo returns customer detail with time/fromBank events and hides staff fields", async () => {
    const res = await req("GET", "/api/me/tickets/TKT-20261207-0001", { as: "customer" });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      ticketNumber: "TKT-20261207-0001",
      subject: "Transfer gagal",
      category: "TRANSACTION_DISPUTE",
      status: "WAITING_CUSTOMER",
      stage: 2,
      stageLabel: "Diproses",
      needsAction: true,
      slaDueAt: null,
      resolutionNotes: null,
      createdAt: T0.toISOString(),
      updatedAt: T1.toISOString(),
      events: [
        { type: "CREATED", status: "CREATED", message: null, time: T0.toISOString(), fromBank: true },
        { type: "STATUS_CHANGED", status: "WAITING_CUSTOMER", message: "Mohon kirim bukti transfer", time: T1.toISOString(), fromBank: true },
      ],
    });
    expect((await req("GET", "/api/me/tickets/MISSING", { as: "customer" })).status).toBe(404);
  });

  test("POST /api/me/tickets/:ticketNo/reply validates message and forwards CIF from token", async () => {
    const res = await req("POST", "/api/me/tickets/TKT-20261207-0001/reply", { as: "customer", body: { message: " Sudah dikirim " } });
    expect(res.status).toBe(200);
    expect(seen.at(-1)).toEqual(["replyToTicket", { cif: "SIM-CIF-01", ticketNumber: "TKT-20261207-0001", message: "Sudah dikirim" }]);
    expect(res.body.data?.status).toBe("IN_PROGRESS");
    expect(res.body.data?.needsAction).toBe(false);

    expect((await req("POST", "/api/me/tickets/TKT-20261207-0001/reply", { as: "customer", body: { message: "   " } })).status).toBe(400);
  });

  test("only logged-in wondr customers may access /api/me/tickets*", async () => {
    expect((await req("GET", "/api/me/tickets", { as: "guest" })).status).toBe(403);
    expect((await req("GET", "/api/me/tickets", { as: "caller-call-token" })).status).toBe(403);
    expect((await req("GET", "/api/me/tickets", { as: "agent" })).status).toBe(401);
    expect((await req("GET", "/api/me/tickets")).status).toBe(401);
    expect((await req("POST", "/api/me/tickets/TKT-1/reply", { as: "guest", body: { message: "hi" } })).status).toBe(403);
  });
});

describe("guest ticket lookup (POST /api/guest/tickets/lookup)", () => {
  test("returns customer-safe ticket detail without auth, validates body, and rate limits per ticket and per IP", async () => {
    const okRes = await req("POST", "/api/guest/tickets/lookup", {
      body: { ticketNumber: " TKT-20261207-0001 ", phone: " 0812-1111-2222 " },
      headers: { "x-forwarded-for": "10.0.0.1" },
    });
    expect(okRes.status).toBe(200);
    expect(seen.at(-1)).toEqual(["lookupGuestTicket", { ticketNumber: "TKT-20261207-0001", phone: "0812-1111-2222" }]);
    expect(okRes.body.data).toMatchObject({ ticketNumber: "TKT-20261207-0001", stage: 2, stageLabel: "Diproses", needsAction: false });
    expect(JSON.stringify(okRes.body)).not.toContain("description");
    expect(JSON.stringify(okRes.body)).not.toContain("contactPhone");

    // Validation error -> 400.
    expect(
      (await req("POST", "/api/guest/tickets/lookup", { body: { ticketNumber: "", phone: "0812" }, headers: { "x-forwarded-for": "10.0.0.99" } })).status,
    ).toBe(400);

    // Per-ticket rate limit (2 per ticket) triggers even when the IP changes (case-normalized ticket number).
    expect(
      (await req("POST", "/api/guest/tickets/lookup", { body: { ticketNumber: "tkt-20261207-0001", phone: "0812" }, headers: { "x-forwarded-for": "10.0.0.2" } })).status,
    ).toBe(200);
    const ticketLimited = await req("POST", "/api/guest/tickets/lookup", {
      body: { ticketNumber: "TKT-20261207-0001", phone: "0812" },
      headers: { "x-forwarded-for": "10.0.0.3" },
    });
    expect(ticketLimited.status).toBe(429);
    expect(ticketLimited.headers.get("retry-after")).toBeTruthy();

    // Per-IP rate limit (4 per IP) triggers across distinct ticket numbers from the same IP.
    for (let i = 1; i <= 4; i++) {
      expect(
        (await req("POST", "/api/guest/tickets/lookup", { body: { ticketNumber: `TKT-20261207-010${i}`, phone: "0812" }, headers: { "x-forwarded-for": "10.0.0.50" } })).status,
      ).toBe(200);
    }
    const ipLimited = await req("POST", "/api/guest/tickets/lookup", {
      body: { ticketNumber: "TKT-20261207-0105", phone: "0812" },
      headers: { "x-forwarded-for": "10.0.0.50" },
    });
    expect(ipLimited.status).toBe(429);
    expect(ipLimited.headers.get("retry-after")).toBeTruthy();
  });
});

describe("caller callback route (POST /api/calls/:uuid/callback)", () => {
  test("creates a callback ticket (201) with optional phone, empty body, or omitted body, and accepts any caller token kind", async () => {
    // Omitted body (no content-type / body).
    const noBody = await req("POST", "/api/calls/SIM-CALL-03/callback", { as: "customer" });
    expect(noBody.status).toBe(201);
    expect(noBody.body.data).toMatchObject({ ticketNumber: "TKT-20261207-0009", subject: "Permintaan dihubungi kembali", stage: 1, stageLabel: "Dibuat" });
    expect(seen.at(-1)).toEqual([
      "requestCallback",
      {
        caller: { type: "AUTHENTICATED", cif: "SIM-CIF-01", wondrUserId: "u-1", fullName: "Nadia", phone: "0812", deviceId: "dev-1" },
        uuid: "SIM-CALL-03",
        phone: undefined,
      },
    ]);

    // Empty object body.
    expect((await req("POST", `/api/calls/${guestCallUuid}/callback`, { as: "guest", body: {} })).status).toBe(201);
    expect(seen.at(-1)).toMatchObject(["requestCallback", { caller: { type: "GUEST", callUuid: guestCallUuid }, uuid: guestCallUuid, phone: undefined }]);

    // Body with phone and caller call token.
    expect((await req("POST", "/api/calls/SIM-CALL-03/callback", { as: "caller-call-token", body: { phone: " 0812-3456-7890 " } })).status).toBe(201);
    expect(seen.at(-1)).toEqual([
      "requestCallback",
      { caller: { type: "CALL_TOKEN", callUuid: "SIM-CALL-03", deviceId: "dev-2" }, uuid: "SIM-CALL-03", phone: "0812-3456-7890" },
    ]);

    // Validation error -> 400.
    expect((await req("POST", "/api/calls/SIM-CALL-03/callback", { as: "guest", body: { phone: "   " } })).status).toBe(400);
    expect((await req("POST", "/api/calls/SIM-CALL-03/callback", { as: "guest", body: { phone: "1".repeat(21) } })).status).toBe(400);
  });

  test("only caller tokens are accepted (401 for staff, agent call token, and anonymous)", async () => {
    for (const as of ["none", "agent", "supervisor", "admin", "agent-call-token"] as const) {
      expect((await req("POST", "/api/calls/SIM-CALL-03/callback", { as })).status).toBe(401);
    }
  });
});
