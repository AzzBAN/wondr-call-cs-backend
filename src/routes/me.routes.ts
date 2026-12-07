import { Router } from "express";
import type { MeController } from "../controllers/me.controller";
import type { TicketController } from "../controllers/ticket.controller";
import type { Policies } from "../policies/policies";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: MeController;
  ticketController?: Pick<TicketController, "listMyTickets" | "getMyTicket" | "replyToTicket">;
  policies: Pick<Policies, "requireCustomer">;
};

/** What a logged-in wondr customer sees of their own data. Mounted at /api/me. */
export function makeMeRoutes({ controller, ticketController, policies }: Deps): Router {
  const router = Router();
  router.get("/calls", policies.requireCustomer, makeCallback(controller.listMyCalls)); // ?from=&to=&page=1&pageSize=20
  if (ticketController) {
    router.get("/tickets", policies.requireCustomer, makeCallback(ticketController.listMyTickets));
    router.get("/tickets/:ticketNo", policies.requireCustomer, makeCallback(ticketController.getMyTicket));
    router.post("/tickets/:ticketNo/reply", policies.requireCustomer, makeCallback(ticketController.replyToTicket));
  }
  return router;
}
