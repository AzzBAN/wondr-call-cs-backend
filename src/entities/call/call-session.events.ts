import type { DomainEvent } from "../aggregate-root";

// One domain event = one CALL_EVENT row. Values match ck_call_event_event_type / ck_call_event_actor_type.

export const CALL_EVENT_TYPES = ["CREATED", "RINGING", "REJECTED", "RING_TIMEOUT", "ANSWERED", "RECONNECTED", "ENDED", "CANCELLED", "MISSED", "FAILED", "VERIFIED", "VERIFICATION_FAILED", "CARD_BLOCKED", "FRAUD_REPORTED"] as const;
export type CallEventType = (typeof CALL_EVENT_TYPES)[number];

/** Who did it. Staff actors carry their STAFF_USER id; SYSTEM/CALLER never do (ck_call_event_actor_id). */
export type Actor = { readonly type: "SYSTEM" } | { readonly type: "CALLER" } | { readonly type: "AGENT"; readonly id: number } | { readonly type: "ADMIN"; readonly id: number };

export const SYSTEM: Actor = { type: "SYSTEM" };
export const CALLER: Actor = { type: "CALLER" };
export const agent = (id: number): Actor => ({ type: "AGENT", id });

export interface CallEvent extends DomainEvent {
  readonly type: CallEventType;
  readonly actor: Actor;
  /** CALL_EVENT.detail, VARCHAR2(500). Never put card numbers, birth dates or mother's maiden names here. */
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
