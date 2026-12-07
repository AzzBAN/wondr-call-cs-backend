import { DomainError } from "../domain-error";
import type { TicketStatus } from "./ticket.entity";

export class InvalidTicketInput extends DomainError {
  readonly code = "INVALID_TICKET_INPUT";
}

export class InvalidTicketTransition extends DomainError {
  readonly code = "INVALID_TICKET_TRANSITION";
  constructor(from: TicketStatus, to: TicketStatus) {
    super(`Ticket cannot go from ${from} to ${to}`);
  }
}

/** COMPLETED and CANCELLED are final: no change, note or reply is accepted any more. */
export class TicketClosed extends DomainError {
  readonly code = "TICKET_CLOSED";
  constructor() {
    super("This ticket is closed and cannot be changed");
  }
}

/** A customer can only reply while the bank is waiting for them. */
export class TicketNotWaiting extends DomainError {
  readonly code = "TICKET_NOT_WAITING_CUSTOMER";
  constructor() {
    super("This ticket is not waiting for a reply from the customer");
  }
}

/** The number the repository was about to use was taken by a concurrent request (uq_ticket_number). Safe to retry with a fresh one. */
export class TicketNumberTaken extends DomainError {
  readonly code = "TICKET_NUMBER_TAKEN";
  constructor(number: string) {
    super(`Ticket number ${number} was taken by another request`);
  }
}
