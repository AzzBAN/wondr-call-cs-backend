import { Router, type RequestHandler } from "express";
import type { AuthController } from "../controllers/auth.controller";
import type { Policies } from "../policies/policies";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: AuthController;
  policies: Pick<Policies, "requireStaff" | "limitStaffLogin" | "limitGuestSession">;
};

/**
 * Sign-in endpoints. Mounted at /api: staff login and profile at /api/auth/staff/*, the guest session at
 * /api/guest/session. They issue and describe credentials, so nothing here may be cached.
 */
export function makeAuthRoutes({ controller, policies }: Deps): Router {
  const router = Router();
  // Per route, not router.use: this router is mounted at /api and would otherwise touch every API response.
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  };

  router.post("/auth/staff/login", noStore, ...policies.limitStaffLogin, makeCallback(controller.loginStaff)); // { email, password }
  router.get("/auth/staff/me", noStore, policies.requireStaff(), makeCallback(controller.getStaffMe));
  router.post("/guest/session", noStore, ...policies.limitGuestSession, makeCallback(controller.startGuestSession)); // { deviceId, guestName?, guestPhone? }

  return router;
}
