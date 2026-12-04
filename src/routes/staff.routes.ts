import { Router, type RequestHandler } from "express";
import type { StaffController } from "../controllers/staff.controller";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: StaffController;
  /** Must allow only logged-in staff allowed to manage staff accounts (ADMIN once staff auth exists). */
  guard: RequestHandler;
};

/** Staff account endpoints. Mounted at /api/staff. */
export function makeStaffRoutes({ controller, guard }: Deps): Router {
  const router = Router();
  router.use(guard);

  router.post("/", makeCallback(controller.createStaff)); // { fullName, email, password, role, employeeCode? }
  router.get("/", makeCallback(controller.listStaff)); // ?q=&role=AGENT&page=1&pageSize=20
  router.get("/:id", makeCallback(controller.getStaff));

  return router;
}
