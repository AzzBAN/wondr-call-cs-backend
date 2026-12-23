import { Router } from "express";
import type { DashboardController } from "../controllers/dashboard.controller";
import type { PerformanceController } from "../controllers/performance.controller";
import type { Policies } from "../policies/policies";
import { makeCallback } from "./make-callback";
import { makeStreamCallback } from "./make-stream-callback";

type Deps = {
  controller: DashboardController;
  performanceController: Pick<PerformanceController, "getTeamPerformance">;
  policies: Pick<Policies, "requireStaff">;
};

/**
 * Supervisor dashboard. Mounted at /api/dashboard (PRD §3.2: Supervisor and Admin).
 * The stream is read-only server-sent events; the token travels in `Authorization`, never in the URL.
 */
export function makeDashboardRoutes({ controller, performanceController, policies }: Deps): Router {
  const viewers = policies.requireStaff("SUPERVISOR", "ADMIN");
  const router = Router();

  router.get("/stream", viewers, makeStreamCallback(controller.openStream));
  router.get("/snapshot", viewers, makeCallback(controller.getSnapshot));
  router.get("/callbacks", viewers, makeCallback(controller.listCallbacks)); // ?date=YYYY-MM-DD&handled=false&page=1&pageSize=20
  router.get("/performance", viewers, makeCallback(performanceController.getTeamPerformance)); // ?period=today|week|month

  return router;
}
