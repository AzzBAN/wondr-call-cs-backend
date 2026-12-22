import type { CallerLocation, CallSessionSummary, CallStatus } from "../entities/call/call-session.entity";
import type { CallEventType } from "../entities/call/call-session.events";
import type { StaffSummary } from "../entities/staff/staff.entity";
import type { EventBus } from "../shared/event-bus";

/**
 * What happened, published by use cases after commit. Subscribers: signaling (Socket.IO rooms), the
 * supervisor dashboard (SSE) and media-room cleanup. In-process only: each subscriber picks what it may
 * show to its audience (e.g. agent notes never reach the caller).
 */
export type AppEvent =
  /** A call changed. `cause` is the CALL_EVENT that was written; one event per CALL_EVENT row. */
  | { type: "CALL_CHANGED"; cause: CallEventType; call: CallSessionSummary }
  /** Core banking confirmed a block (published in addition to CALL_CHANGED cause CARD_BLOCKED). */
  | { type: "CARD_BLOCKED"; callUuid: string; maskedNumber: string; blockRef: string; blockedAt: Date }
  /** An agent's availability changed (including login/offline/wrap-up and dispatch). */
  | { type: "AGENT_CHANGED"; staff: StaffSummary }
  /** A follow-up ticket was created, or changed. `callUuid` is the originating call. */
  | { type: "TICKET_CREATED"; ticketNumber: string; subject: string; callUuid: string | null }
  | { type: "TICKET_CHANGED"; ticketNumber: string }
  /** Reminder for an agent whose call has been on hold for at least CALL_HOLD_REMIND_SEC. */
  | { type: "HOLD_REMINDER"; callUuid: string; agentId: number; heldSec: number }
  /** The caller shared their position (every share). For the call's agent only: never the caller, wallboard or logs. */
  | { type: "LOCATION_UPDATED"; callUuid: string; agentId: number | null; status: CallStatus; location: CallerLocation };


export type AppEventBus = EventBus<AppEvent>;
