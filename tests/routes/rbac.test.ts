import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Router } from "express";
import type { Server } from "node:http";
import { SignJWT } from "jose";
import { makeAuthController } from "../../src/controllers/auth.controller";
import { makeCallController } from "../../src/controllers/call.controller";
import { makeCustomerController } from "../../src/controllers/customer.controller";
import { makeDashboardController } from "../../src/controllers/dashboard.controller";
import { makeMeController } from "../../src/controllers/me.controller";
import { makePerformanceController } from "../../src/controllers/performance.controller";
import { makeRealtimeController } from "../../src/controllers/realtime.controller";
import { makeRecordingController } from "../../src/controllers/recording.controller";
import { makeStaffController } from "../../src/controllers/staff.controller";
import { makeTicketController } from "../../src/controllers/ticket.controller";
import { Staff, type StaffSummary } from "../../src/entities/staff/staff.entity";
import type { StaffCallSummary } from "../../src/use-cases/call.use-cases";
import { makeAuthRoutes } from "../../src/routes/auth.routes";
import { makeCallRoutes } from "../../src/routes/call.routes";
import { makeCustomerRoutes } from "../../src/routes/customer.routes";
import { makeDashboardRoutes } from "../../src/routes/dashboard.routes";
import { makeMeRoutes } from "../../src/routes/me.routes";
import { makeInternalRoutes } from "../../src/routes/internal.routes";
import { makeTurnRoutes } from "../../src/routes/realtime.routes";
import { makeCallRecordingRoutes, makeRecordingRoutes } from "../../src/routes/recording.routes";
import { makeStaffRoutes } from "../../src/routes/staff.routes";
import { makeGuestTicketRoutes, makeTicketRoutes } from "../../src/routes/ticket.routes";
import { AppError } from "../../src/shared/app-error";
import { setupLogger } from "../../src/shared/logger";
import type { CallUseCases } from "../../src/use-cases/call.use-cases";
import type { CustomerUseCases } from "../../src/use-cases/customer.use-cases";
import type { DashboardSnapshot, DashboardUseCases } from "../../src/use-cases/dashboard.use-cases";
import type { PerformanceReport, TeamPerformanceReport } from "../../src/use-cases/performance.use-cases";
import type { RecordingUseCases } from "../../src/use-cases/recording.use-cases";
import type { StaffUseCases } from "../../src/use-cases/staff.use-cases";
import type { CustomerTicketDetail, StaffTicketDetail, TicketUseCases } from "../../src/use-cases/ticket.use-cases";
import { makeAuthKit, SFU_WEBHOOK_KEY, T0, TEST_RATE_LIMITS, TEST_SECRET } from "../policies/auth-fakes";
import { FAKE_SESSION } from "./fake-realtime";
import { listen, send } from "./test-server";

// PRD §3.2 / plan Task 4: every route, every kind of credential. The real policies, tokens and
// controllers run; only the use cases behind them are fakes that record that they were reached.

const CUSTOMER = { id: 1, cif: "CIF-1", wondrUserId: null, fullName: "Nadia", phone: null };
const CALL: StaffCallSummary = {
  id: 1, uuid: "CALL-1", callerType: "AUTHENTICATED", customerId: 1, customer: CUSTOMER, deviceId: "dev-1", guestName: null, guestPhone: null,
  callReason: "GENERAL", verificationStatus: "LOGGED_IN", failedVerifications: 0, transactionCheckPassed: false, verifiedBy: null, verifiedAt: null,
  agentId: null, status: "QUEUED", queuedAt: T0, answeredAt: null, endedAt: null, durationSec: null, endedBy: null,
  agentNotes: null, candidateType: null, heldAt: null,
};
const STAFF: StaffSummary = { id: 7, fullName: "Rina", email: "rina@bni.co.id", role: "AGENT", isActive: true, lastLoginAt: null, agent: { employeeCode: "E7", availability: "OFFLINE", statusChangedAt: T0 } };
const TICKET_STAFF: StaffTicketDetail = {
  ticketNumber: "TKT-20261207-0001", subject: "S", category: "GENERAL", priority: "MEDIUM", status: "CREATED", callUuid: "CALL-1",
  customer: null, contactPhone: "0812", createdBy: 1, assignedTo: null, resolutionNotes: null, slaDueAt: T0, overdue: false,
  resolvedAt: null, createdAt: T0, updatedAt: T0, description: "D", events: [],
};
const TICKET_CUSTOMER: CustomerTicketDetail = {
  ticketNumber: "TKT-20261207-0001", subject: "S", category: "GENERAL", status: "CREATED", slaDueAt: T0,
  resolutionNotes: null, createdAt: T0, updatedAt: T0, events: [],
};
const SNAPSHOT: DashboardSnapshot = {
  queue: { emergency: 0, standard: 0, averageWaitSec: 0, longestWaitSec: 0, emergencySlaBreached: false, calls: [] },
  activeCalls: 0,
  onHold: 0,
  today: { total: 0, ended: 0, missed: 0, cancelled: 0, failed: 0, abandonedRatePct: 0, averageHandleSec: null, averageAnswerSec: { emergency: null, standard: null } },
  agents: { counts: { OFFLINE: 0, AVAILABLE: 0, BUSY: 0, WRAP_UP: 0, AWAY: 0 }, roster: [] },
  tickets: { open: 0, overdue: 0, unassigned: 0 },
  generatedAt: T0,
};
const NO_CALLS = { calls: 0, resolved: 0, withTicket: 0, averageHandleSec: null };
const PERFORMANCE: PerformanceReport = { period: "week", from: T0, to: T0, totals: NO_CALLS, previous: { from: T0, to: T0, ...NO_CALLS }, volume: [], trend: [], categories: [] };
const TEAM_PERFORMANCE: TeamPerformanceReport = { ...PERFORMANCE, agents: [] };
const page = <T>(items: T[]) => ({ items, page: 1, pageSize: 20, total: items.length });

const reached: string[] = [];
const hit = <T>(name: string, result: T) => async () => {
  reached.push(name);
  return result;
};

const callUseCases = {
  startCall: hit("startCall", CALL),
  getQueuePosition: hit("getQueuePosition", { status: "QUEUED" as const, position: 1 }),
  cancelCall: hit("cancelCall", CALL),
  hangUpCall: hit("hangUpCall", CALL),
  listCalls: hit("listCalls", page([CALL])),
  getCall: hit("getCall", CALL),
  listCallEvents: hit("listCallEvents", []),
  answerCall: hit("answerCall", CALL),
  rejectCall: hit("rejectCall", CALL),
  endCall: hit("endCall", CALL),
  holdCall: hit("holdCall", CALL),
  resumeCall: hit("resumeCall", CALL),
  updateCallNotes: hit("updateCallNotes", CALL),
  verifyCaller: hit("verifyCaller", { match: true, verificationStatus: "VERIFIED" as const, attemptsLeft: 3, customer: CUSTOMER }),
  checkTransactions: hit("checkTransactions", { match: false, verificationStatus: "VERIFIED" as const, attemptsLeft: 2, transactions: null }),
  decideTransactionCheck: hit("decideTransactionCheck", { transactionCheckPassed: true, verificationStatus: "VERIFIED" as const, attemptsLeft: 3 }),
  listCallerCards: hit("listCallerCards", []),
  blockCard: hit("blockCard", { cardId: 1, blockRef: "BLK-1", blockedAt: T0 }),
  reportFraud: hit("reportFraud", CALL),
  cancelCallAsSupervisor: hit("cancelCallAsSupervisor", CALL),
  forceAgentOffline: hit("forceAgentOffline", STAFF),
  shareLocation: hit("shareLocation", { sharedAt: T0 }),
} satisfies Partial<CallUseCases>;
const customerUseCases = {
  createCustomer: hit("createCustomer", CUSTOMER),
  listCustomers: hit("listCustomers", page([CUSTOMER])),
  getCustomer: hit("getCustomer", CUSTOMER),
  updateCustomer: hit("updateCustomer", CUSTOMER),
  deleteCustomer: hit("deleteCustomer", { cif: "CIF-1", deleted: true as const }),
  listCustomerCalls: hit("listCustomerCalls", page([CALL])),
} satisfies Partial<CustomerUseCases>;
const staffUseCases = {
  createStaff: hit("createStaff", STAFF),
  listStaff: hit("listStaff", page([STAFF])),
  getStaff: hit("getStaff", STAFF),
  updateStaff: hit("updateStaff", STAFF),
  deactivateStaff: hit("deactivateStaff", STAFF),
  setMyAvailability: hit("setMyAvailability", STAFF),
} satisfies Partial<StaffUseCases>;
const ticketUseCases = {
  createTicket: hit("createTicket", TICKET_STAFF),
  listTickets: hit("listTickets", page([TICKET_STAFF])),
  getTicket: hit("getTicket", TICKET_STAFF),
  updateTicket: hit("updateTicket", TICKET_STAFF),
  addTicketNote: hit("addTicketNote", TICKET_STAFF),
  listMyTickets: hit("listMyTickets", page([TICKET_CUSTOMER])),
  getMyTicket: hit("getMyTicket", TICKET_CUSTOMER),
  replyToTicket: hit("replyToTicket", TICKET_CUSTOMER),
  lookupGuestTicket: hit("lookupGuestTicket", TICKET_CUSTOMER),
  requestCallback: hit("requestCallback", TICKET_CUSTOMER),
} satisfies Partial<TicketUseCases>;
const dashboardUseCases = {
  getSnapshot: hit("getSnapshot", SNAPSHOT),
  listCallbacks: hit("listCallbacks", page([])),
  async openStream({ sink }: { sink: { send: (e: { id: number; type: "snapshot"; snapshot: DashboardSnapshot }) => void; end: () => void } }) {
    reached.push("openStream");
    sink.send({ id: 1, type: "snapshot", snapshot: SNAPSHOT });
    sink.end();
    return { close: () => undefined };
  },
} satisfies Partial<DashboardUseCases>;

const recordingUseCases = {
  listRecordings: hit("listRecordings", page([])),
  getRecording: hit("getRecording", { recording: { callId: 1, callUuid: "CALL-1", agentId: 7, agentName: "Rina", callReason: "GENERAL", verificationStatus: "LOGGED_IN", consentTextVersion: "v1", mimeType: "audio/ogg;codecs=opus", sizeBytes: 1, durationSec: 1, startedAt: T0, stoppedAt: T0, retainUntil: T0, purgedAt: null }, call: CALL, consent: { textVersion: "v1", textHash: "h", decidedAt: T0 }, timeline: [] }),
  listRecordingAccess: hit("listRecordingAccess", page([])),
  issuePlaybackUrl: hit("issuePlaybackUrl", { url: "/api/recordings/CALL-1/audio?token=x", expiresAt: T0 }),
  streamRecording: hit("streamRecording", { bytes: new Uint8Array(4), mimeType: "audio/ogg;codecs=opus" }),
  ingestRecording: hit("ingestRecording", { created: true, recording: { callUuid: "CALL-1", storagePath: "p", sizeBytes: 1, durationSec: 1, startedAt: T0, stoppedAt: T0, retainUntil: T0 } }),
  markRecordingFailed: hit("markRecordingFailed", undefined),
} satisfies Partial<RecordingUseCases>;

type Actor =
  | "none" | "garbage" | "agent" | "supervisor" | "admin" | "deactivatedAgent" | "forgedStaff"
  | "guest" | "callerCallToken" | "agentCallToken" | "customer";
const STAFF_ACTORS = ["agent", "supervisor", "admin"] as const;
const CALLER_ACTORS = ["guest", "callerCallToken", "customer"] as const;

const kit = makeAuthKit({ ...TEST_RATE_LIMITS, guestSessionPerIp: 10_000, staffLoginPerIp: 10_000, staffRefreshPerIp: 10_000 });
const tokens: Partial<Record<Actor, string>> = {};

type Route = { method: string; path: string; body?: unknown; allowed: readonly Actor[]; deniedStaffStatus?: number };
const ANY_STAFF = ["agent", "supervisor", "admin"] as const;
const callBody = { callReason: "GENERAL" };
const ROUTES: Route[] = [
  // caller
  { method: "POST", path: "/api/calls", body: callBody, allowed: ["guest", "customer"] }, // a call token cannot start a call (403, see below)
  { method: "GET", path: "/api/calls/CALL-1/queue-position", allowed: CALLER_ACTORS },
  { method: "POST", path: "/api/calls/CALL-1/cancel", allowed: CALLER_ACTORS },
  { method: "POST", path: "/api/calls/CALL-1/hang-up", allowed: CALLER_ACTORS },
  { method: "POST", path: "/api/calls/CALL-1/location", body: { latitude: -6.2, longitude: 106.8, capturedAt: "2026-12-02T08:00:00Z" }, allowed: CALLER_ACTORS },
  { method: "POST", path: "/api/calls/CALL-1/callback", body: {}, allowed: CALLER_ACTORS },
  // caller or the call's agent (session for the signaling socket, TURN credentials)
  { method: "POST", path: "/api/calls/CALL-1/session", allowed: ["agent", ...CALLER_ACTORS] },
  { method: "GET", path: "/api/turn-credentials", allowed: ["agent", ...CALLER_ACTORS] },
  // staff reads
  { method: "GET", path: "/api/calls", allowed: ANY_STAFF },
  { method: "GET", path: "/api/calls/CALL-1", allowed: ANY_STAFF },
  { method: "GET", path: "/api/calls/CALL-1/events", allowed: ANY_STAFF },
  { method: "GET", path: "/api/customers", allowed: ANY_STAFF },
  { method: "GET", path: "/api/customers/CIF-1", allowed: ANY_STAFF },
  { method: "GET", path: "/api/customers/CIF-1/calls", allowed: ANY_STAFF },
  { method: "GET", path: "/api/tickets", allowed: ANY_STAFF },
  { method: "GET", path: "/api/tickets/TKT-1", allowed: ANY_STAFF },
  // agent + supervisor (tickets write)
  { method: "POST", path: "/api/tickets", body: { callUuid: "CALL-1", subject: "S", description: "D" }, allowed: ["agent", "supervisor"] },
  { method: "PATCH", path: "/api/tickets/TKT-1", body: { priority: "HIGH" }, allowed: ["agent", "supervisor"] },
  { method: "POST", path: "/api/tickets/TKT-1/notes", body: { message: "M", isPublic: true }, allowed: ["agent", "supervisor"] },
  // agent only
  { method: "POST", path: "/api/calls/CALL-1/answer", allowed: ["agent"] },
  { method: "POST", path: "/api/calls/CALL-1/reject", allowed: ["agent"] },
  { method: "POST", path: "/api/calls/CALL-1/end", body: {}, allowed: ["agent"] },
  { method: "POST", path: "/api/calls/CALL-1/hold", allowed: ["agent"] },
  { method: "POST", path: "/api/calls/CALL-1/resume", allowed: ["agent"] },
  { method: "PUT", path: "/api/calls/CALL-1/notes", body: { notes: "n" }, allowed: ["agent"] },

  { method: "POST", path: "/api/calls/CALL-1/verify", body: { phone: "08", birthDate: "1990-01-01", motherMaidenName: "S" }, allowed: ["agent"] },
  { method: "POST", path: "/api/calls/CALL-1/transaction-check", body: { cardLast4: "0003" }, allowed: ["agent"] },
  { method: "POST", path: "/api/calls/CALL-1/transaction-check/decision", body: { confirmed: true }, allowed: ["agent"] },
  { method: "GET", path: "/api/calls/CALL-1/cards", allowed: ["agent"] },
  { method: "POST", path: "/api/calls/CALL-1/cards/5/block", body: { reason: "LOST" }, allowed: ["agent"] },
  { method: "POST", path: "/api/calls/CALL-1/fraud-report", body: { summary: "s" }, allowed: ["agent"] },
  { method: "PUT", path: "/api/staff/me/availability", body: { availability: "AVAILABLE" }, allowed: ["agent"] },
  { method: "GET", path: "/api/staff/me/performance", allowed: ["agent"] },
  // supervisor
  { method: "POST", path: "/api/calls/CALL-1/cancel-queued", allowed: ["supervisor"] },
  // supervisor + admin
  { method: "POST", path: "/api/staff/7/force-offline", body: {}, allowed: ["supervisor", "admin"] },
  { method: "GET", path: "/api/staff", allowed: ["supervisor", "admin"] },
  { method: "GET", path: "/api/staff/7", allowed: ["supervisor", "admin"] },
  { method: "GET", path: "/api/dashboard/snapshot", allowed: ["supervisor", "admin"] },
  { method: "GET", path: "/api/dashboard/callbacks", allowed: ["supervisor", "admin"] },
  { method: "GET", path: "/api/dashboard/performance", allowed: ["supervisor", "admin"] },
  // recordings: SUPERVISOR + ADMIN read, only SUPERVISOR gets a playback link (R4)
  { method: "GET", path: "/api/recordings", allowed: ["supervisor", "admin"] },
  { method: "GET", path: "/api/calls/CALL-1/recording", allowed: ["supervisor", "admin"] },
  { method: "GET", path: "/api/calls/CALL-1/recording/access", allowed: ["supervisor", "admin"] },
  { method: "GET", path: "/api/calls/CALL-1/recording-url", allowed: ["supervisor"] },
  // admin only
  { method: "POST", path: "/api/staff", body: { fullName: "A", email: "a@b.co", password: "12345678", role: "ADMIN" }, allowed: ["admin"] },
  { method: "PATCH", path: "/api/staff/7", body: { fullName: "B" }, allowed: ["admin"] },
  { method: "DELETE", path: "/api/staff/7", allowed: ["admin"] },
  { method: "POST", path: "/api/customers", body: { cif: "CIF-9", fullName: "N" }, allowed: ["admin"] },
  { method: "PATCH", path: "/api/customers/CIF-1", body: { fullName: "N" }, allowed: ["admin"] },
  { method: "DELETE", path: "/api/customers/CIF-1", allowed: ["admin"] },
  // any logged-in staff
  { method: "GET", path: "/api/auth/staff/me", allowed: ANY_STAFF },
  // customer only
  { method: "GET", path: "/api/me/calls", allowed: ["customer"] },
  { method: "GET", path: "/api/me/tickets", allowed: ["customer"] },
  { method: "GET", path: "/api/me/tickets/TKT-1", allowed: ["customer"] },
  { method: "POST", path: "/api/me/tickets/TKT-1/reply", body: { message: "hi" }, allowed: ["customer"] },
];
/** Routes anyone may call (public) or SSE streams tested in their own suite (dashboard.routes.test.ts). */
const PUBLIC = [
  "POST /api/auth/staff/login",
  "POST /api/auth/staff/refresh",
  "POST /api/auth/staff/logout",
  "POST /api/guest/session",
  "POST /api/guest/tickets/lookup",
  "GET /api/dashboard/stream",
];
/** Not bearer-token routes: the audio takes a recording token in `?token=`, /internal the SFU's X-Api-Key (own tests below). */
const SPECIAL = ["GET /api/recordings/:uuid/audio", "POST /internal/sfu/recordings/:uuid", "POST /internal/sfu/recordings/:uuid/failed"];

const isStaffRoute = (r: Route) => r.allowed.some((a) => (STAFF_ACTORS as readonly string[]).includes(a));
const isCallerRoute = (r: Route) => r.allowed.some((a) => (CALLER_ACTORS as readonly string[]).includes(a));

/** What a route must answer for an actor that is not allowed. */
function expectedDenial(route: Route, actor: Actor): 401 | 403 {
  if (isStaffRoute(route)) return (STAFF_ACTORS as readonly string[]).includes(actor) ? 403 : 401;
  // A call token is a caller, but may only continue its call, not start one.
  if (route.method === "POST" && route.path === "/api/calls" && actor === "callerCallToken") return 403;
  // /api/me wants a customer, so a guest or call token is 403; staff, forged and expired credentials are not callers at all.
  if (route.path.startsWith("/api/me")) return actor === "guest" || actor === "callerCallToken" ? 403 : 401;
  return 401;
}

let base = "";
const servers: Server[] = [];
const routers: Record<string, Router> = {};
beforeAll(async () => {
  setupLogger("silent");
  tokens.agent = (await kit.addStaff("AGENT")).token;
  tokens.supervisor = (await kit.addStaff("SUPERVISOR")).token;
  tokens.admin = (await kit.addStaff("ADMIN")).token;
  tokens.deactivatedAgent = (await kit.addStaff("AGENT", { active: false })).token;
  tokens.forgedStaff = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer("wondr-cs-backend").setAudience("cs-staff").setSubject("3").setIssuedAt(Math.floor(T0.getTime() / 1000)).setExpirationTime(Math.floor(T0.getTime() / 1000) + 600).sign(new TextEncoder().encode("another-secret-another-secret-12345"));
  tokens.garbage = "not.a.token";
  tokens.guest = (await kit.authUseCases.startGuestSession({ deviceId: "dev-1", guestName: "Budi", guestPhone: null })).token;
  tokens.callerCallToken = (await kit.tokens.issueCallToken({ callUuid: "CALL-1", role: "CALLER", deviceId: "dev-1", staffId: null })).token;
  tokens.agentCallToken = (await kit.tokens.issueCallToken({ callUuid: "CALL-1", role: "AGENT", deviceId: "staff-1", staffId: 1 })).token;
  tokens.customer = kit.wondr.tokenFor({ type: "AUTHENTICATED", cif: "CIF-1", wondrUserId: "u1", fullName: "Nadia", phone: null, deviceId: "dev-1" });

  const realtimeController = makeRealtimeController({
    createCallSession: hit("createCallSession", { call: CALL, session: FAKE_SESSION }),
    getTurnCredentials: hit("getTurnCredentials", { iceServers: FAKE_SESSION.iceServers, iceExpiresAt: FAKE_SESSION.iceExpiresAt }),
  });
  routers.turn = makeTurnRoutes({ controller: realtimeController, policies: kit.policies });
  const ticketController = makeTicketController(ticketUseCases as unknown as TicketUseCases);
  const dashboardController = makeDashboardController(dashboardUseCases as unknown as DashboardUseCases);
  const performanceController = makePerformanceController({
    getTeamPerformance: hit("getTeamPerformance", TEAM_PERFORMANCE),
    getMyPerformance: hit("getMyPerformance", PERFORMANCE),
  });
  const callController = makeCallController(callUseCases as unknown as CallUseCases, { issueSession: async () => FAKE_SESSION });
  routers.auth = makeAuthRoutes({ controller: makeAuthController({ authUseCases: kit.authUseCases, staffUseCases: staffUseCases as unknown as StaffUseCases }), policies: kit.policies });
  routers.calls = makeCallRoutes({ controller: callController, realtimeController, ticketController, policies: kit.policies });
  routers.customers = makeCustomerRoutes({ controller: makeCustomerController(customerUseCases as unknown as CustomerUseCases), policies: kit.policies });
  routers.me = makeMeRoutes({ controller: makeMeController(customerUseCases), ticketController, policies: kit.policies });
  routers.staff = makeStaffRoutes({ controller: makeStaffController(staffUseCases as unknown as StaffUseCases), callController, performanceController, policies: kit.policies });
  routers.tickets = makeTicketRoutes({ controller: ticketController, policies: kit.policies });
  routers.guestTickets = makeGuestTicketRoutes({ controller: ticketController, policies: kit.policies });
  routers.dashboard = makeDashboardRoutes({ controller: dashboardController, performanceController, policies: kit.policies });
  const recordingController = makeRecordingController(recordingUseCases as unknown as RecordingUseCases);
  routers.callRecordings = makeCallRecordingRoutes({ controller: recordingController, policies: kit.policies });
  routers.recordings = makeRecordingRoutes({ controller: recordingController, policies: kit.policies });
  routers.internal = makeInternalRoutes({ controller: recordingController, policies: kit.policies, maxBytes: 1024 });
  const routes = Router()
    .use("/api", routers.auth!)
    .use("/api/calls", routers.calls!)
    .use("/api/calls", routers.callRecordings!)
    .use("/api/recordings", routers.recordings!)
    .use("/internal/sfu/recordings", routers.internal!)
    .use("/api/customers", routers.customers!)
    .use("/api/me", routers.me!)
    .use("/api/staff", routers.staff!)
    .use("/api/turn-credentials", routers.turn!)
    .use("/api/tickets", routers.tickets!)
    .use("/api/guest/tickets", routers.guestTickets!)
    .use("/api/dashboard", routers.dashboard!);
  const started = await listen(routes);
  base = started.base;
  servers.push(started.server);
});
afterAll(() => servers.forEach((s) => s.close()));

/** A staff token issued now; the tests move the clock past its hour. */
async function expiredStaffToken(): Promise<string> {
  const { token } = await kit.tokens.issueStaffToken(3);
  return token;
}

describe("route table is complete", () => {
  test("every registered route is in the matrix, and every matrix route is registered", () => {
    const prefixes: Record<string, string> = {
      auth: "/api",
      calls: "/api/calls",
      customers: "/api/customers",
      me: "/api/me",
      staff: "/api/staff",
      turn: "/api/turn-credentials",
      tickets: "/api/tickets",
      guestTickets: "/api/guest/tickets",
      dashboard: "/api/dashboard",
      callRecordings: "/api/calls",
      recordings: "/api/recordings",
      internal: "/internal/sfu/recordings",
    };
    const registered: string[] = [];
    for (const [name, router] of Object.entries(routers)) {
      for (const layer of router.stack as { route?: { path: string; methods: Record<string, boolean> } }[]) {
        if (!layer.route) continue;
        for (const method of Object.keys(layer.route.methods)) {
          const path = prefixes[name]! + (layer.route.path === "/" ? "" : layer.route.path);
          registered.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }
    const generic = (path: string) =>
      path
        .replace(/\/CALL-1/, "/:uuid")
        .replace(/\/cards\/5/, "/cards/:cardId")
        .replace(/\/CIF-(1|9)\b/, "/:cif")
        .replace(/\/staff\/7/, "/staff/:id")
        .replace(/\/TKT-1/, "/:ticketNo");
    const matrix = ROUTES.map((r) => `${r.method} ${generic(r.path)}`);
    expect([...registered].sort()).toEqual([...matrix, ...PUBLIC, ...SPECIAL].sort());
  });
});

describe("RBAC matrix", () => {
  const actors: Actor[] = ["none", "garbage", "agent", "supervisor", "admin", "deactivatedAgent", "forgedStaff", "guest", "callerCallToken", "agentCallToken", "customer"];

  for (const route of ROUTES) {
    describe(`${route.method} ${route.path}`, () => {
      for (const actor of actors) {
        const allowed = route.allowed.includes(actor);
        const expected = allowed ? "2xx" : String(actor === "none" || actor === "garbage" ? 401 : expectedDenial(route, actor));
        test(`${actor} → ${expected}`, async () => {
          const before = reached.length;
          const res = await send(base, route.method, route.path, { token: tokens[actor], body: route.body });
          if (allowed) {
            expect(res.status).toBeGreaterThanOrEqual(200);
            expect(res.status).toBeLessThan(300);
            expect(reached.length).toBe(before + 1);
          } else {
            const status = actor === "none" || actor === "garbage" ? 401 : expectedDenial(route, actor);
            expect(res.status).toBe(status);
            expect(reached.length).toBe(before); // the controller never ran
            if (status === 401) expect(res.headers.get("www-authenticate")).toBe("Bearer");
          }
        });
      }

      test("an expired staff token → 401", async () => {
        const token = await expiredStaffToken();
        kit.clock.now = new Date(T0.getTime() + 3600_000 + 1000);
        try {
          const before = reached.length;
          const res = await send(base, route.method, route.path, { token, body: route.body });
          expect(res.status).toBe(401);
          expect(reached.length).toBe(before);
        } finally {
          kit.clock.now = T0;
        }
      });
    });
  }

  test("a call token may continue its own call but never start one (403), an AGENT call token is nothing (401)", async () => {
    const before = reached.length;
    expect((await send(base, "POST", "/api/calls", { token: tokens.callerCallToken, body: callBody })).status).toBe(403);
    expect((await send(base, "POST", "/api/calls", { token: tokens.agentCallToken, body: callBody })).status).toBe(401);
    expect(reached.length).toBe(before);
  });

  test("a recording token is no credential anywhere else: 401 on every bearer route", async () => {
    const { token } = await kit.tokens.issueRecordingToken({ callUuid: "CALL-1", staffId: 1, tokenId: "t" });
    const before = reached.length;
    for (const route of ROUTES) {
      const res = await send(base, route.method, route.path, { token, body: route.body });
      expect(res.status, `${route.method} ${route.path}`).toBe(401);
    }
    expect(reached.length).toBe(before);
  });

  test("/internal/sfu takes only the SFU key: no key, staff, caller and recording tokens are 401; the key is 2xx", async () => {
    const recording = (await kit.tokens.issueRecordingToken({ callUuid: "CALL-1", staffId: 1, tokenId: "t" })).token;
    const failedBody = { consentId: 1, result: "FAILED", reason: "x" };
    const before = reached.length;
    for (const token of [undefined, tokens.agent, tokens.supervisor, tokens.admin, tokens.guest, tokens.callerCallToken, tokens.customer, recording, "garbage"]) {
      const res = await send(base, "POST", "/internal/sfu/recordings/CALL-1/failed", { token, body: failedBody });
      expect(res.status).toBe(401);
      expect((await send(base, "POST", "/internal/sfu/recordings/CALL-1/failed", { headers: { "x-api-key": token ?? "" }, body: failedBody })).status).toBe(401);
    }
    expect(reached.length).toBe(before);
    const res = await fetch(`${base}/internal/sfu/recordings/CALL-1/failed`, { method: "POST", headers: { "x-api-key": SFU_WEBHOOK_KEY, "content-type": "application/json" }, body: JSON.stringify(failedBody) });
    expect(res.status).toBe(204);
    expect(reached.length).toBe(before + 1);
  });

  test("the audio route takes only a recording token for that call, in the query: staff and caller tokens (header or query) are 401", async () => {
    const audio = (qs: string, headers: Record<string, string> = {}) => fetch(`${base}/api/recordings/CALL-1/audio${qs}`, { headers });
    const good = (await kit.tokens.issueRecordingToken({ callUuid: "CALL-1", staffId: 1, tokenId: "t" })).token;
    const other = (await kit.tokens.issueRecordingToken({ callUuid: "CALL-2", staffId: 1, tokenId: "t" })).token;
    const before = reached.length;
    for (const t of [tokens.agent, tokens.supervisor, tokens.admin, tokens.guest, tokens.callerCallToken, tokens.customer, other, "garbage"]) {
      expect((await audio(`?token=${t}`)).status).toBe(401);
      expect((await audio("", { authorization: `Bearer ${t}` })).status).toBe(401);
    }
    expect((await audio("")).status).toBe(401);
    expect((await audio("", { authorization: `Bearer ${good}` })).status).toBe(401); // the header does not count
    expect(reached.length).toBe(before);
    expect((await audio(`?token=${good}`)).status).toBe(200);
  });

  test("an expired recording token is 401 at the policy, before any use case", async () => {
    const { token } = await kit.tokens.issueRecordingToken({ callUuid: "CALL-1", staffId: 1, tokenId: "t" });
    kit.clock.now = new Date(T0.getTime() + 301_000);
    try {
      const before = reached.length;
      expect((await fetch(`${base}/api/recordings/CALL-1/audio?token=${token}`)).status).toBe(401);
      expect(reached.length).toBe(before);
    } finally {
      kit.clock.now = T0;
    }
  });

  test("a staff token is never a caller or a customer, and a customer token is never staff", async () => {
    for (const as of ["agent", "supervisor", "admin"] as const) {
      expect((await send(base, "POST", "/api/calls", { token: tokens[as], body: callBody })).status).toBe(401);
      expect((await send(base, "GET", "/api/me/calls", { token: tokens[as] })).status).toBe(401);
    }
    expect((await send(base, "GET", "/api/calls", { token: tokens.customer })).status).toBe(401);
  });

  test("credentials only count in the Authorization header: not as Basic, lowercase scheme ok, no token in query or cookie", async () => {
    const t = tokens.admin!;
    expect((await send(base, "GET", "/api/staff", { headers: { authorization: `Basic ${t}` } })).status).toBe(401);
    expect((await send(base, "GET", "/api/staff", { headers: { authorization: t } })).status).toBe(401);
    expect((await send(base, "GET", "/api/staff", { headers: { authorization: `Bearer ${t} extra` } })).status).toBe(401);
    expect((await send(base, "GET", "/api/staff", { headers: { authorization: `Bearer ${"a".repeat(5000)}` } })).status).toBe(401);
    expect((await send(base, "GET", `/api/staff?token=${t}`)).status).toBe(401);
    expect((await send(base, "GET", "/api/staff", { headers: { cookie: `token=${t}` } })).status).toBe(401);
    expect((await send(base, "GET", "/api/staff", { headers: { authorization: `bearer ${t}` } })).status).toBe(200);
  });

  test("the role is read from the database: a promoted or demoted account changes at once", async () => {
    const staff = await kit.addStaff("AGENT");
    expect((await send(base, "GET", "/api/staff", { token: staff.token })).status).toBe(403);
    const row = kit.staffRepository.rows.get(staff.id)!;
    kit.staffRepository.rows.set(staff.id, Staff.restore({ ...row.snapshot(), role: "ADMIN", agent: null }));
    expect((await send(base, "GET", "/api/staff", { token: staff.token })).status).toBe(200);
    row.deactivate(T0);
    kit.staffRepository.rows.set(staff.id, Staff.restore({ ...kit.staffRepository.rows.get(staff.id)!.snapshot(), isActive: false }));
    expect((await send(base, "GET", "/api/staff", { token: staff.token })).status).toBe(401);
  });

  test("a Wondr outage is a 503, not a 401", async () => {
    kit.wondr.error = new AppError("SERVICE_UNAVAILABLE", "Wondr Auth is unavailable");
    try {
      const res = await send(base, "POST", "/api/calls", { token: tokens.customer, body: callBody });
      expect(res.status).toBe(503);
      expect(res.body.error?.code).toBe("SERVICE_UNAVAILABLE");
      // Our own tokens do not depend on Wondr.
      expect((await send(base, "POST", "/api/calls", { token: tokens.guest, body: callBody })).status).toBe(201);
      // Garbage never reaches Wondr, so it stays a 401 during the outage.
      expect((await send(base, "POST", "/api/calls", { token: "not.a.token", body: callBody })).status).toBe(401);
    } finally {
      kit.wondr.error = null;
    }
  });

  test("nothing sensitive is echoed: no token, hash or secret in any response", async () => {
    const res = await fetch(`${base}/api/staff`, { headers: { authorization: `Bearer ${tokens.forgedStaff}` } });
    const text = await res.text();
    expect(text).not.toContain(tokens.forgedStaff!);
    expect(text).not.toContain(TEST_SECRET);
  });
});
