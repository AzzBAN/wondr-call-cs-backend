import { Router, type RequestHandler } from "express";
import type { StaffController } from "../controllers/staff.controller";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: StaffController;
  /** Must allow only logged-in staff allowed to manage staff accounts (ADMIN once staff auth exists). */
  guard: RequestHandler;
  /** Must allow any logged-in staff member (defaults to `guard` while devStaffAuth is in place). */
  requireStaff?: RequestHandler;
};

/** Staff account endpoints. Mounted at /api/staff. */
export function makeStaffRoutes({ controller, guard, requireStaff = guard }: Deps): Router {
  const router = Router();

  // Registered before /:id so "me" is never coerced as a numeric staff id.
  router.put("/me/availability", requireStaff, makeCallback(controller.setMyAvailability));

  router.post("/", guard, makeCallback(controller.createStaff)); // { fullName, email, password, role, employeeCode? }
  router.get("/", guard, makeCallback(controller.listStaff)); // ?q=&role=AGENT&page=1&pageSize=20
  router.get("/:id", guard, makeCallback(controller.getStaff));
  router.patch("/:id", guard, makeCallback(controller.updateStaff));
  router.delete("/:id", guard, makeCallback(controller.deactivateStaff));

  return router;
}
