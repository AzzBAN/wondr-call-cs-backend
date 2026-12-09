import z from "zod";
import {
  customerStage,
  TICKET_CATEGORIES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  type TicketCategory,
  type TicketPriority,
  type TicketStatus,
} from "../entities/ticket/ticket.entity";
import type { TicketEventType, TicketEventView } from "../entities/ticket/ticket.events";
import type {
  CustomerTicket,
  CustomerTicketDetail,
  CustomerTicketEvent,
  StaffTicketDetail,
  StaffTicketSummary,
} from "../use-cases/ticket.use-cases";

// HTTP shapes only: request schemas (zod) and response mappers. Use-case inputs live in use-cases/ticket.use-cases.ts.
// Limits match the Ticket entity (entities/ticket/ticket.entity.ts) and TICKET/TICKET_EVENT columns.

// ---- Helpers

/** Express gives a single query param as `string` and a repeated one as `string[]`; normalize both to an array. */
const StatusFilter = z
  .union([z.enum(TICKET_STATUSES), z.array(z.enum(TICKET_STATUSES))])
  .optional()
  .transform((v): TicketStatus[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]));

const QueryBoolean = z
  .enum(["true", "false"])
  .transform((v) => v === "true");

// ---- Requests

export const TicketNumberParams = z.object({
  ticketNo: z.string().trim().min(1).max(30),
});
export type TicketNumberParams = z.infer<typeof TicketNumberParams>;

export const CreateTicketBody = z.object({
  callUuid: z.string().trim().min(1).max(26),
  category: z.enum(TICKET_CATEGORIES).optional(),
  priority: z.enum(TICKET_PRIORITIES).optional(),
  subject: z.string().trim().min(1).max(150),
  description: z.string().trim().min(1).max(1000),
  contactPhone: z.string().trim().min(1).max(20).optional(),
});
export type CreateTicketBody = z.infer<typeof CreateTicketBody>;

export const ListTicketsQuery = z.object({
  status: StatusFilter,
  category: z.enum(TICKET_CATEGORIES).optional(),
  priority: z.enum(TICKET_PRIORITIES).optional(),
  assignedTo: z.union([z.literal("me"), z.coerce.number().int().positive()]).optional(),
  unassigned: QueryBoolean.optional(),
  overdue: QueryBoolean.optional(),
  dueWithinHours: z.coerce.number().positive().max(24 * 365).optional(),
  cif: z.string().trim().min(1).max(20).optional(),
  callUuid: z.string().trim().min(1).max(26).optional(),
  q: z.string().trim().min(1).max(150).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListTicketsQuery = z.infer<typeof ListTicketsQuery>;

export const UpdateTicketBody = z.object({
  status: z.enum(TICKET_STATUSES).optional(),
  assignedTo: z.number().int().positive().optional(),
  priority: z.enum(TICKET_PRIORITIES).optional(),
  message: z.string().trim().min(1).max(1000).optional(),
  resolutionNotes: z.string().trim().min(1).max(1000).optional(),
});
export type UpdateTicketBody = z.infer<typeof UpdateTicketBody>;

export const AddTicketNoteBody = z.object({
  message: z.string().trim().min(1).max(1000),
  isPublic: z.boolean(),
});
export type AddTicketNoteBody = z.infer<typeof AddTicketNoteBody>;

export const ListMyTicketsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListMyTicketsQuery = z.infer<typeof ListMyTicketsQuery>;

export const ReplyToTicketBody = z.object({
  message: z.string().trim().min(1).max(1000),
});
export type ReplyToTicketBody = z.infer<typeof ReplyToTicketBody>;

export const LookupGuestTicketBody = z.object({
  ticketNumber: z.string().trim().min(1).max(30),
  phone: z.string().trim().min(1).max(20),
});
export type LookupGuestTicketBody = z.infer<typeof LookupGuestTicketBody>;

/** Body may be empty `{}` or omitted when the caller already has a phone on file. */
export const RequestCallbackBody = z.object({
  phone: z.string().trim().min(1).max(20).optional(),
});
export type RequestCallbackBody = z.infer<typeof RequestCallbackBody>;

// ---- Responses (staff)

export type StaffTicketResponse = {
  ticketNumber: string;
  subject: string;
  category: TicketCategory;
  priority: TicketPriority;
  status: TicketStatus;
  callUuid: string | null;
  customer: { cif: string; fullName: string } | null;
  contactPhone: string | null;
  createdBy: number | null;
  assignedTo: { id: number; fullName: string } | null;
  resolutionNotes: string | null;
  slaDueAt: string;
  overdue: boolean;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export function toStaffTicketResponse(t: StaffTicketSummary): StaffTicketResponse {
  return {
    ticketNumber: t.ticketNumber,
    subject: t.subject,
    category: t.category,
    priority: t.priority,
    status: t.status,
    callUuid: t.callUuid,
    customer: t.customer && { cif: t.customer.cif, fullName: t.customer.fullName },
    contactPhone: t.contactPhone,
    createdBy: t.createdBy,
    assignedTo: t.assignedTo && { id: t.assignedTo.id, fullName: t.assignedTo.fullName },
    resolutionNotes: t.resolutionNotes,
    slaDueAt: t.slaDueAt.toISOString(),
    overdue: t.overdue,
    resolvedAt: t.resolvedAt?.toISOString() ?? null,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

export type StaffTicketEventResponse = {
  type: TicketEventType;
  fromStatus: TicketStatus | null;
  toStatus: TicketStatus | null;
  actorType: TicketEventView["actorType"];
  actorId: number | null;
  actorName: string | null;
  isPublic: boolean;
  message: string | null;
  occurredAt: string;
};

export type StaffTicketDetailResponse = StaffTicketResponse & {
  description: string;
  events: StaffTicketEventResponse[];
};

export function toStaffTicketDetailResponse(t: StaffTicketDetail): StaffTicketDetailResponse {
  return {
    ...toStaffTicketResponse(t),
    description: t.description,
    events: t.events.map((e) => ({
      type: e.type,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      actorType: e.actorType,
      actorId: e.actorId,
      actorName: e.actorName,
      isPublic: e.isPublic,
      message: e.message,
      occurredAt: e.occurredAt.toISOString(),
    })),
  };
}

// ---- Responses (customer & guest): never expose description, internal notes, staff ids/names or contactPhone

export type CustomerTicketResponse = {
  ticketNumber: string;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  stage: 1 | 2 | 3;
  stageLabel: "Dibuat" | "Diproses" | "Selesai" | "Dibatalkan";
  needsAction: boolean;
  slaDueAt: string | null;
  resolutionNotes: string | null;
  createdAt: string;
  updatedAt: string;
};

export function toCustomerTicketResponse(t: CustomerTicket): CustomerTicketResponse {
  const { stage, label: stageLabel, needsAction } = customerStage(t.status);
  return {
    ticketNumber: t.ticketNumber,
    subject: t.subject,
    category: t.category,
    status: t.status,
    stage,
    stageLabel,
    needsAction,
    slaDueAt: t.slaDueAt?.toISOString() ?? null,
    resolutionNotes: t.resolutionNotes,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

export type CustomerTicketEventResponse = {
  type: CustomerTicketEvent["type"];
  status: TicketStatus | null;
  message: string | null;
  time: string;
  fromBank: boolean;
};

export type CustomerTicketDetailResponse = CustomerTicketResponse & {
  events: CustomerTicketEventResponse[];
};

export function toCustomerTicketDetailResponse(t: CustomerTicketDetail): CustomerTicketDetailResponse {
  return {
    ...toCustomerTicketResponse(t),
    events: t.events.map((e) => ({
      type: e.type,
      status: e.status,
      message: e.message,
      time: e.occurredAt.toISOString(),
      fromBank: e.fromBank,
    })),
  };
}
