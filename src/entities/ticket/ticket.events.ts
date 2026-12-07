import type { DomainEvent } from "../aggregate-root";
import type { Actor } from "../call/call-session.events";
import type { TicketStatus } from "./ticket.entity";

// One domain event = one TICKET_EVENT row. Values match ck_tevent_type / ck_tevent_actor_type.

export const TICKET_EVENT_TYPES = ["CREATED", "ASSIGNED", "STATUS_CHANGED", "PUBLIC_UPDATE", "INTERNAL_NOTE", "CUSTOMER_REPLY"] as const;
export type TicketEventType = (typeof TICKET_EVENT_TYPES)[number];

export interface TicketEvent extends DomainEvent {
  readonly type: TicketEventType;
  /** Staff actors carry their STAFF_USER id; SYSTEM and CALLER never do (ck_tevent_actor). */
  readonly actor: Actor;
  readonly fromStatus: TicketStatus | null;
  readonly toStatus: TicketStatus | null;
  /** The customer sees public events on the ticket timeline; internal notes and assignments never leave the bank (ck_tevent_internal). */
  readonly isPublic: boolean;
  /** TICKET_EVENT.message, VARCHAR2(1000). */
  readonly message: string | null;
}

/** One stored TICKET_EVENT row as read back for the timeline. `actorName` is the staff member's name; never shown to customers. */
export type TicketEventView = {
  type: TicketEventType;
  fromStatus: TicketStatus | null;
  toStatus: TicketStatus | null;
  actorType: Actor["type"];
  actorId: number | null;
  actorName: string | null;
  isPublic: boolean;
  message: string | null;
  occurredAt: Date;
};
