import { Router, type RequestHandler } from "express";
import type { CallController } from "../controllers/call.controller";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: CallController;
  /** Sets req.caller (wondr or guest token) or answers 401. */
  requireCaller: RequestHandler;
  /** Sets req.staffId (staff login) or answers 401. */
  requireStaff: RequestHandler;
};

/**
 * Call endpoints. Mounted at /api/calls.
 * Caller routes (wondr app) and staff routes (dashboard) share the prefix; each route names its policy.
 */
export function makeCallRoutes({ controller, requireCaller, requireStaff }: Deps): Router {
  const router = Router();

  // ---- caller (wondr app)
  router.post("/", requireCaller, makeCallback(controller.startCall)); // { callReason }
  router.get("/:uuid/queue-position", requireCaller, makeCallback(controller.getQueuePosition));
  router.post("/:uuid/cancel", requireCaller, makeCallback(controller.cancelCall));
  router.post("/:uuid/hang-up", requireCaller, makeCallback(controller.hangUpCall));

  // ---- staff (dashboard)
  router.get("/", requireStaff, makeCallback(controller.listCalls)); // ?q=&status=QUEUED&page=1&pageSize=20
  router.get("/:uuid", requireStaff, makeCallback(controller.getCall));
  router.get("/:uuid/events", requireStaff, makeCallback(controller.listCallEvents));
  router.post("/:uuid/answer", requireStaff, makeCallback(controller.answerCall));
  router.post("/:uuid/reject", requireStaff, makeCallback(controller.rejectCall));
  router.post("/:uuid/end", requireStaff, makeCallback(controller.endCall)); // { notes? }
  router.put("/:uuid/notes", requireStaff, makeCallback(controller.updateCallNotes)); // { notes }
  router.post("/:uuid/verify", requireStaff, makeCallback(controller.verifyCaller)); // { phone, birthDate, motherMaidenName }
  router.get("/:uuid/cards", requireStaff, makeCallback(controller.listCallerCards));
  router.post("/:uuid/cards/:cardId/block", requireStaff, makeCallback(controller.blockCard)); // { reason }
  router.post("/:uuid/fraud-report", requireStaff, makeCallback(controller.reportFraud)); // { summary }

  return router;
}
