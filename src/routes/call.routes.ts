import { Router } from "express";
import type { CallController } from "../controllers/call.controller";
import type { RealtimeController } from "../controllers/realtime.controller";
import type { TicketController } from "../controllers/ticket.controller";
import type { Policies } from "../policies/policies";
import { makeCallback } from "./make-callback";
import { noStore } from "./realtime.routes";

type Deps = {
  controller: CallController;
  /** The call's realtime session (token for signaling + TURN credentials). */
  realtimeController: Pick<RealtimeController, "createCallSession">;
  /** PRD §4.3: caller "Minta Dihubungi Kembali". */
  ticketController?: Pick<TicketController, "requestCallback">;
  policies: Pick<Policies, "requireCaller" | "requireStaff" | "requireCallParticipant" | "limitLocationShare">;
};

/**
 * Call endpoints. Mounted at /api/calls (PRD §3.2).
 * Caller routes (wondr app), agent routes and supervisor routes share the prefix; each route names its policy.
 */
export function makeCallRoutes({ controller, realtimeController, ticketController, policies }: Deps): Router {
  const { requireCaller, requireStaff, requireCallParticipant, limitLocationShare } = policies;
  const router = Router();

  // ---- caller (wondr, guest or call token). Ownership of the call is checked by the use case.
  router.post("/", noStore, requireCaller, makeCallback(controller.startCall)); // { callReason, context? } → call + session
  router.get("/:uuid/queue-position", requireCaller, makeCallback(controller.getQueuePosition));
  router.post("/:uuid/cancel", requireCaller, makeCallback(controller.cancelCall));
  router.post("/:uuid/hang-up", requireCaller, makeCallback(controller.hangUpCall));
  // { latitude, longitude, accuracy?, capturedAt } → { sharedAt }
  router.post("/:uuid/location", requireCaller, ...limitLocationShare, makeCallback(controller.shareLocation));
  if (ticketController) {
    router.post("/:uuid/callback", requireCaller, makeCallback(ticketController.requestCallback)); // { phone? }
  }

  // ---- caller or the call's agent: a fresh session to rejoin or renew the token
  router.post("/:uuid/session", noStore, requireCallParticipant, makeCallback(realtimeController.createCallSession));

  // ---- staff reads
  const readers = requireStaff("AGENT", "SUPERVISOR", "ADMIN");
  router.get("/", readers, makeCallback(controller.listCalls)); // ?q=&status=QUEUED&page=1&pageSize=20
  router.get("/:uuid", readers, makeCallback(controller.getCall));
  router.get("/:uuid/events", readers, makeCallback(controller.listCallEvents));

  // ---- agent
  const agent = requireStaff("AGENT");
  router.post("/:uuid/answer", noStore, agent, makeCallback(controller.answerCall)); // → call + session
  router.post("/:uuid/reject", agent, makeCallback(controller.rejectCall));
  router.post("/:uuid/end", agent, makeCallback(controller.endCall)); // { notes? }
  router.post("/:uuid/hold", agent, makeCallback(controller.holdCall));
  router.post("/:uuid/resume", agent, makeCallback(controller.resumeCall));
  router.put("/:uuid/notes", agent, makeCallback(controller.updateCallNotes)); // { notes }

  router.post("/:uuid/verify", agent, makeCallback(controller.verifyCaller)); // { phone, birthDate, motherMaidenName }
  // Guests need this check before the card and fraud routes below.
  router.post("/:uuid/transaction-check", noStore, agent, makeCallback(controller.checkTransactions)); // { accountNumber } or { cardLast4 }
  router.post("/:uuid/transaction-check/decision", noStore, agent, makeCallback(controller.decideTransactionCheck)); // { confirmed }
  router.get("/:uuid/cards", agent, makeCallback(controller.listCallerCards));
  router.post("/:uuid/cards/:cardId/block", agent, makeCallback(controller.blockCard)); // { reason }
  router.post("/:uuid/fraud-report", agent, makeCallback(controller.reportFraud)); // { summary }

  // ---- supervisor
  router.post("/:uuid/cancel-queued", requireStaff("SUPERVISOR"), makeCallback(controller.cancelCallAsSupervisor));

  return router;
}
