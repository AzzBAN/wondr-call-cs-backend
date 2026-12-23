import type { DomainEvent } from "../aggregate-root";

// One domain event = one CALL_EVENT row. Values match ck_call_event_event_type / ck_call_event_actor_type.

export const CALL_EVENT_TYPES = [
  "CREATED",
  "RINGING",
  "REJECTED",
  "RING_TIMEOUT",
  "ANSWERED",
  "RECONNECTED",
  "ENDED",
  "CANCELLED",
  "MISSED",
  "FAILED",
  "VERIFIED",
  "VERIFICATION_FAILED",
  "TRANSACTIONS_VIEWED",
  "TRANSACTIONS_CONFIRMED",
  "CARD_BLOCKED",
  "FRAUD_REPORTED",
  "MEDIA_CONNECTED",
  "MEDIA_DISCONNECTED",
  "MEDIA_RECONNECTED",
  "SIGNALING_DISCONNECTED",
  "SIGNALING_RECONNECTED",
  "RECORDING_CONSENT_GIVEN",
  "RECORDING_CONSENT_DECLINED",
  "RECORDING_STARTED",
  "RECORDING_STOPPED",
  "TICKET_CREATED",
  "HOLD_STARTED",
  "HOLD_ENDED",
  "LOCATION_SHARED",
] as const;

export type CallEventType = (typeof CALL_EVENT_TYPES)[number];

/** Who did it. Staff actors carry their STAFF_USER id; SYSTEM/CALLER never do (ck_call_event_actor_id). */
export type Actor =
  | { readonly type: "SYSTEM" }
  | { readonly type: "CALLER" }
  | { readonly type: "AGENT"; readonly id: number }
  | { readonly type: "SUPERVISOR"; readonly id: number }
  | { readonly type: "ADMIN"; readonly id: number };

export const SYSTEM: Actor = { type: "SYSTEM" };
export const CALLER: Actor = { type: "CALLER" };
export const agent = (id: number): Actor => ({ type: "AGENT", id });
export const supervisor = (id: number): Actor => ({ type: "SUPERVISOR", id });
export const admin = (id: number): Actor => ({ type: "ADMIN", id });

/** The actor for a staff member acting in their own role (AGENT, SUPERVISOR or ADMIN). */
export function staffActor(role: "AGENT" | "SUPERVISOR" | "ADMIN", id: number): Actor {
  return { type: role, id };
}

export interface CallEvent extends DomainEvent {
  readonly type: CallEventType;
  readonly actor: Actor;
  /** CALL_EVENT.detail, VARCHAR2(500). Never put card or account numbers, transactions, birth dates or mother's maiden names here. */
  readonly detail: string | null;
}

/** One stored CALL_EVENT row, as read back for the audit trail. */
export type CallEventView = {
  type: CallEventType;
  actorType: Actor["type"];
  actorId: number | null;
  detail: string | null;
  occurredAt: Date;
};
