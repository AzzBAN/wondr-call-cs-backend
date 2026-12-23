import { Router } from "express";
import type { CallController } from "../controllers/call.controller";
import type { PerformanceController } from "../controllers/performance.controller";
import type { StaffController } from "../controllers/staff.controller";
import type { Policies } from "../policies/policies";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: StaffController;
  /** `forceAgentOffline` is a call use case (it can end the agent's call), but its route lives under /api/staff. */
  callController: Pick<CallController, "forceAgentOffline">;
  performanceController: Pick<PerformanceController, "getMyPerformance">;
  policies: Pick<Policies, "requireStaff">;
};

/** Staff account endpoints. Mounted at /api/staff. */
export function makeStaffRoutes({ controller, callController, performanceController, policies }: Deps): Router {
  const router = Router();
  const { requireStaff } = policies;
  const admin = requireStaff("ADMIN");

  // Registered before /:id so "me" is never coerced as a numeric staff id.
  router.put("/me/availability", requireStaff("AGENT"), makeCallback(controller.setMyAvailability));
  router.get("/me/performance", requireStaff("AGENT"), makeCallback(performanceController.getMyPerformance)); // ?period=today|week|month

  router.post("/:id/force-offline", requireStaff("SUPERVISOR", "ADMIN"), makeCallback(callController.forceAgentOffline)); // { endActiveCall? }

  router.get("/", requireStaff("SUPERVISOR", "ADMIN"), makeCallback(controller.listStaff)); // ?q=&role=AGENT&page=1&pageSize=20
  router.get("/:id", requireStaff("SUPERVISOR", "ADMIN"), makeCallback(controller.getStaff));
  router.post("/", admin, makeCallback(controller.createStaff)); // { fullName, email, password, role }
  router.patch("/:id", admin, makeCallback(controller.updateStaff));
  router.delete("/:id", admin, makeCallback(controller.deactivateStaff));

  return router;
}
