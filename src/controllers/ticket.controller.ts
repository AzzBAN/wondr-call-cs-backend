import type { TicketUseCases } from "../use-cases/ticket.use-cases";
import { CallUuidParams } from "./call.dto";
import { callerOf, created, customerOf, ok, staffIdOf, staffRoleOf, validateRequest, type Controller } from "./http";
import {
  AddTicketNoteBody,
  CreateTicketBody,
  ListMyTicketsQuery,
  ListTicketsQuery,
  LookupGuestTicketBody,
  ReplyToTicketBody,
  RequestCallbackBody,
  TicketNumberParams,
  toCustomerTicketDetailResponse,
  toCustomerTicketResponse,
  toStaffTicketDetailResponse,
  toStaffTicketResponse,
  UpdateTicketBody,
} from "./ticket.dto";

/** Ticket use cases that have an HTTP route. `expireWaitingTickets` is called only by the background sweep. */
type HttpTicketUseCase =
  | "createTicket"
  | "listTickets"
  | "getTicket"
  | "updateTicket"
  | "addTicketNote"
  | "listMyTickets"
  | "getMyTicket"
  | "replyToTicket"
  | "lookupGuestTicket"
  | "requestCallback";

/** One handler per HTTP ticket use case, same name. Identity always comes from the policy, never the body. */
export type TicketController = Readonly<Record<HttpTicketUseCase, Controller>>;

export function makeTicketController(useCases: Pick<TicketUseCases, HttpTicketUseCase>): TicketController {
  const controller: TicketController = {
    // ---- staff

    async createTicket(req) {
      const actor = { staffId: staffIdOf(req), role: staffRoleOf(req) };
      const { body } = validateRequest(req, { body: CreateTicketBody });
      return created(toStaffTicketDetailResponse(await useCases.createTicket({ actor, ...body })));
    },

    async listTickets(req) {
      const staffId = staffIdOf(req);
      const { query } = validateRequest(req, { query: ListTicketsQuery });
      const assignedTo = query.assignedTo === "me" ? staffId : (query.assignedTo ?? null);
      const result = await useCases.listTickets({
        q: query.q ?? null,
        statuses: query.status,
        category: query.category ?? null,
        priority: query.priority ?? null,
        assignedTo,
        unassigned: query.unassigned ?? false,
        overdue: query.overdue ?? false,
        dueWithinHours: query.dueWithinHours ?? null,
        cif: query.cif ?? null,
        callUuid: query.callUuid ?? null,
        page: query.page,
        pageSize: query.pageSize,
      });
      return ok({ ...result, items: result.items.map(toStaffTicketResponse) });
    },

    async getTicket(req) {
      staffIdOf(req);
      const { params } = validateRequest(req, { params: TicketNumberParams });
      return ok(toStaffTicketDetailResponse(await useCases.getTicket({ ticketNumber: params.ticketNo })));
    },

    async updateTicket(req) {
      const actor = { staffId: staffIdOf(req), role: staffRoleOf(req) };
      const { params, body } = validateRequest(req, { params: TicketNumberParams, body: UpdateTicketBody });
      return ok(toStaffTicketDetailResponse(await useCases.updateTicket({ actor, ticketNumber: params.ticketNo, ...body })));
    },

    async addTicketNote(req) {
      const actor = { staffId: staffIdOf(req), role: staffRoleOf(req) };
      const { params, body } = validateRequest(req, { params: TicketNumberParams, body: AddTicketNoteBody });
      return ok(toStaffTicketDetailResponse(await useCases.addTicketNote({ actor, ticketNumber: params.ticketNo, message: body.message, isPublic: body.isPublic })));
    },

    // ---- customer (wondr token)

    async listMyTickets(req) {
      const { cif } = customerOf(req);
      const { query } = validateRequest(req, { query: ListMyTicketsQuery });
      const result = await useCases.listMyTickets({ cif, page: query.page, pageSize: query.pageSize });
      return ok({ ...result, items: result.items.map(toCustomerTicketResponse) });
    },

    async getMyTicket(req) {
      const { cif } = customerOf(req);
      const { params } = validateRequest(req, { params: TicketNumberParams });
      return ok(toCustomerTicketDetailResponse(await useCases.getMyTicket({ cif, ticketNumber: params.ticketNo })));
    },

    async replyToTicket(req) {
      const { cif } = customerOf(req);
      const { params, body } = validateRequest(req, { params: TicketNumberParams, body: ReplyToTicketBody });
      return ok(toCustomerTicketDetailResponse(await useCases.replyToTicket({ cif, ticketNumber: params.ticketNo, message: body.message })));
    },

    // ---- guest

    async lookupGuestTicket(req) {
      const { body } = validateRequest(req, { body: LookupGuestTicketBody });
      return ok(toCustomerTicketDetailResponse(await useCases.lookupGuestTicket(body)));
    },

    // ---- caller

    async requestCallback(req) {
      const caller = callerOf(req);
      const { params, body } = validateRequest(req, { params: CallUuidParams, body: RequestCallbackBody });
      return created(toCustomerTicketDetailResponse(await useCases.requestCallback({ caller, uuid: params.uuid, phone: body.phone })));
    },
  };
  return Object.freeze(controller);
}
