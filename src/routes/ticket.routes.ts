import { Router } from "express";
import type { TicketController } from "../controllers/ticket.controller";
import type { Policies } from "../policies/policies";
import { makeCallback } from "./make-callback";

type StaffDeps = {
  controller: Pick<TicketController, "createTicket" | "listTickets" | "getTicket" | "updateTicket" | "addTicketNote">;
  policies: Pick<Policies, "requireStaff">;
};

/** Staff ticket endpoints. Mounted at /api/tickets (PRD §3.2, §6.4). ADMIN reads only; AGENT and SUPERVISOR may write. */
export function makeTicketRoutes({ controller, policies }: StaffDeps): Router {
  const router = Router();
  const readers = policies.requireStaff("AGENT", "SUPERVISOR", "ADMIN");
  const writers = policies.requireStaff("AGENT", "SUPERVISOR");

  router.post("/", writers, makeCallback(controller.createTicket)); // { callUuid, category?, priority?, subject, description, contactPhone? }
  router.get("/", readers, makeCallback(controller.listTickets)); // ?status=&category=&priority=&assignedTo=&unassigned=&overdue=&dueWithinHours=&cif=&callUuid=&q=&page=&pageSize=
  router.get("/:ticketNo", readers, makeCallback(controller.getTicket));
  router.patch("/:ticketNo", writers, makeCallback(controller.updateTicket)); // { status?, assignedTo?, priority?, message?, resolutionNotes? }
  router.post("/:ticketNo/notes", writers, makeCallback(controller.addTicketNote)); // { message, isPublic }

  return router;
}

type GuestDeps = {
  controller: Pick<TicketController, "lookupGuestTicket">;
  policies: Pick<Policies, "limitTicketLookup">;
};

/** Unauthenticated guest ticket lookup. Mounted at /api/guest/tickets: POST /api/guest/tickets/lookup. */
export function makeGuestTicketRoutes({ controller, policies }: GuestDeps): Router {
  const router = Router();
  router.post("/lookup", ...policies.limitTicketLookup, makeCallback(controller.lookupGuestTicket)); // { ticketNumber, phone }
  return router;
}
