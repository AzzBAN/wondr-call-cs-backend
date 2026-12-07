// All API routes, wired with the real controllers and policies. src/index.ts passes this to createApp.
import { Router } from "express";
import { callController, customerController, staffController } from "../controllers";
import { devCallerAuth, devStaffAuth } from "../policies/dev-auth";
import { makeCallRoutes } from "./call.routes";
import { makeCustomerRoutes } from "./customer.routes";
import { makeStaffRoutes } from "./staff.routes";

export const routes = Router();

// TODO(staff auth): replace devStaffAuth with staff JWT (+ ADMIN-only for /api/staff),
// and devCallerAuth with wondr/guest tokens.
routes.use("/api/customers", makeCustomerRoutes({ controller: customerController, guard: devStaffAuth }));
routes.use("/api/calls", makeCallRoutes({ controller: callController, requireCaller: devCallerAuth, requireStaff: devStaffAuth }));
routes.use("/api/staff", makeStaffRoutes({ controller: staffController, guard: devStaffAuth }));
