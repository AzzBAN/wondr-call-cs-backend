import { Router, type RequestHandler } from "express";
import type { AuthController } from "../controllers/auth.controller";
import type { Policies } from "../policies/policies";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: AuthController;
  policies: Pick<
    Policies,
    "requireStaff" | "limitStaffLogin" | "limitStaffRefresh" | "limitStaffLogout" | "limitGuestSession"
  >;
};

/**
 * Sign-in endpoints. Mounted at /api: staff login, token rotation, logout and profile at /api/auth/staff/*,
 * and the guest session at /api/guest/session. They issue, rotate and revoke credentials, so nothing here may be cached.
 */
export function makeAuthRoutes({ controller, policies }: Deps): Router {
  const router = Router();
  // Per route, not router.use: this router is mounted at /api and would otherwise touch every API response.
  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  };

  router.post("/auth/staff/login", noStore, ...policies.limitStaffLogin, makeCallback(controller.loginStaff)); // { email, password }
  router.post("/auth/staff/refresh", noStore, ...policies.limitStaffRefresh, makeCallback(controller.refreshStaff)); // { refreshToken }
  router.post("/auth/staff/logout", noStore, ...policies.limitStaffLogout, makeCallback(controller.logoutStaff)); // { refreshToken }
  router.get("/auth/staff/me", noStore, policies.requireStaff(), makeCallback(controller.getStaffMe));
  router.post("/guest/session", noStore, ...policies.limitGuestSession, makeCallback(controller.startGuestSession)); // { deviceId, guestName?, guestPhone? }

  return router;
}
