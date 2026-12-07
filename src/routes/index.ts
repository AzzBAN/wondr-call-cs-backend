// All API routes, wired with the real controllers and policies. src/index.ts passes this to createApp.
import { Router } from "express";
import {
  authController,
  callController,
  customerController,
  dashboardController,
  meController,
  realtimeController,
  staffController,
  ticketController,
} from "../controllers";
import { policies } from "../policies";
import { makeAuthRoutes } from "./auth.routes";
import { makeCallRoutes } from "./call.routes";
import { makeCustomerRoutes } from "./customer.routes";
import { makeDashboardRoutes } from "./dashboard.routes";
import { makeMeRoutes } from "./me.routes";
import { makeTurnRoutes } from "./realtime.routes";
import { makeStaffRoutes } from "./staff.routes";
import { makeGuestTicketRoutes, makeTicketRoutes } from "./ticket.routes";

export const routes = Router();

routes.use("/api", makeAuthRoutes({ controller: authController, policies }));
routes.use("/api/customers", makeCustomerRoutes({ controller: customerController, policies }));
routes.use("/api/calls", makeCallRoutes({ controller: callController, realtimeController, ticketController, policies }));
routes.use("/api/me", makeMeRoutes({ controller: meController, ticketController, policies }));
routes.use("/api/staff", makeStaffRoutes({ controller: staffController, callController, policies }));
routes.use("/api/turn-credentials", makeTurnRoutes({ controller: realtimeController, policies }));
routes.use("/api/tickets", makeTicketRoutes({ controller: ticketController, policies }));
routes.use("/api/guest/tickets", makeGuestTicketRoutes({ controller: ticketController, policies }));
routes.use("/api/dashboard", makeDashboardRoutes({ controller: dashboardController, policies }));
