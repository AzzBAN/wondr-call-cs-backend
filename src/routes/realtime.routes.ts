import { Router, type RequestHandler } from "express";
import type { RealtimeController } from "../controllers/realtime.controller";
import type { Policies } from "../policies/policies";
import { makeCallback } from "./make-callback";

/** Responses with tokens or TURN credentials must never be cached. */
export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};

/** TURN credentials. Mounted at /api/turn-credentials. */
export function makeTurnRoutes({ controller, policies }: { controller: Pick<RealtimeController, "getTurnCredentials">; policies: Pick<Policies, "requireCallParticipant"> }): Router {
  const router = Router();
  router.get("/", noStore, policies.requireCallParticipant, makeCallback(controller.getTurnCredentials));
  return router;
}
