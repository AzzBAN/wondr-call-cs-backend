import z from "zod";
import {
  CALL_REASONS,
  CALL_STATUSES,
  type CallReason,
  type CallSessionSummary,
  type CallStatus,
  type VerificationStatus,
} from "../entities/call/call-session.entity";
import type { CallEventView } from "../entities/call/call-session.events";
import { CARD_BLOCK_REASONS, type CardSummary, type TransactionLookupKey, type TransactionSummary } from "../gateways/core-banking/core-banking.client";
import type { IceCredentials } from "../shared/ice-servers";
import type {
  CardBlocked,
  IncomingCall,
  QueuePosition,
  StaffCallSummary,
  TransactionCheckOutcome,
  TransactionDecisionOutcome,
  VerificationOutcome,
} from "../use-cases/call.use-cases";
import type { AgentIncomingCall, RealtimeSession } from "../use-cases/realtime.use-cases";
import { toCustomerResponse, type CustomerResponse } from "./customer.dto";

// HTTP shapes only: request schemas (zod) and response mappers. Use-case inputs live in use-cases/call.use-cases.ts.
// Limits match the entity/DB limits, so a request that passes here never trips a length/format DomainError.

// ---- Requests

export const CallUuidParams = z.object({
  uuid: z.string().trim().min(1).max(26),
});
export type CallUuidParams = z.infer<typeof CallUuidParams>;

export const CallCardParams = CallUuidParams.extend({
  cardId: z.coerce.number().int().positive(),
});
export type CallCardParams = z.infer<typeof CallCardParams>;

export const ListCallSessionsQuery = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(CALL_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListCallSessionsQuery = z.infer<typeof ListCallSessionsQuery>;

/** Non-sensitive hint from the transaction screen (PRD §7.2). The entity rejects anything that looks like a card number. */
export const CallContextBody = z.object({
  txRef: z.string().trim().min(1).max(40).optional(),
  txType: z.string().trim().min(1).max(40).optional(),
  txStatus: z.string().trim().min(1).max(40).optional(),
  cardLast4: z.string().trim().regex(/^\d{4}$/, "must be exactly 4 digits").optional(),
});

export const StartCallBody = z.object({
  callReason: z.enum(CALL_REASONS),
  /** Logged-in customers only; a guest sending it is a 400. */
  context: CallContextBody.optional(),
});
export type StartCallBody = z.infer<typeof StartCallBody>;

export const EndCallBody = z.object({
  notes: z.string().max(1000).optional(),
});
export type EndCallBody = z.infer<typeof EndCallBody>;

export const UpdateNotesBody = z.object({
  notes: z.string().max(1000),
});
export type UpdateNotesBody = z.infer<typeof UpdateNotesBody>;

/** Answers the caller gave; forwarded to core banking, never stored or logged (spec §17). */
export const VerifyCallerBody = z.object({
  phone: z.string().trim().min(1).max(20),
  birthDate: z.iso.date(),
  motherMaidenName: z.string().trim().min(1).max(100),
});
export type VerifyCallerBody = z.infer<typeof VerifyCallerBody>;

/** What the caller gave to find their account: exactly one of the two. Forwarded to core banking, never stored or logged. */
export const CheckTransactionsBody = z
  .object({
    /** Agents type it the way it is printed, so spaces and dashes are dropped. */
    accountNumber: z
      .string()
      .transform((value) => value.replace(/[\s-]/g, ""))
      .pipe(z.string().regex(/^\d{1,20}$/, "must be 1 to 20 digits"))
      .optional(),
    cardLast4: z.string().trim().regex(/^\d{4}$/, "must be exactly 4 digits").optional(),
  })
  .transform(({ accountNumber, cardLast4 }, ctx): TransactionLookupKey => {
    if (accountNumber !== undefined && cardLast4 === undefined) return { accountNumber };
    if (cardLast4 !== undefined && accountNumber === undefined) return { cardLast4 };
    ctx.addIssue({ code: "custom", message: "Send either accountNumber or cardLast4" });
    return z.NEVER;
  });
export type CheckTransactionsBody = z.infer<typeof CheckTransactionsBody>;

export const DecideTransactionCheckBody = z.object({
  confirmed: z.boolean(),
});
export type DecideTransactionCheckBody = z.infer<typeof DecideTransactionCheckBody>;

export const BlockCardBody = z.object({
  reason: z.enum(CARD_BLOCK_REASONS),
});
export type BlockCardBody = z.infer<typeof BlockCardBody>;

export const ReportFraudBody = z.object({
  summary: z.string().trim().min(1).max(500),
});
export type ReportFraudBody = z.infer<typeof ReportFraudBody>;

/** One position of the caller. The limits match the entity; the response is only `{ sharedAt }`. */
export const ShareLocationBody = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  /** Metres. Some phones report none. */
  accuracy: z.number().min(0).max(9_999_999).nullish(),
  capturedAt: z.iso.datetime({ offset: true }),
});
export type ShareLocationBody = z.infer<typeof ShareLocationBody>;

// ---- Responses

/** For the staff dashboard. The internal row id stays inside; `uuid` is the public id. */
export type CallResponse = Omit<CallSessionSummary, "id" | "heldAt"> & {
  onHoldSince: Date | null;
  customer: CustomerResponse | null;
};

export function toCallResponse({ id: _id, heldAt, customer, ...rest }: StaffCallSummary): CallResponse {
  return { ...rest, onHoldSince: heldAt, customer: customer ? toCustomerResponse(customer) : null };
}

/** For the caller's app: no agent ids, notes or verification internals. */
export type CallerCallResponse = {
  uuid: string;
  status: CallStatus;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  queuedAt: Date;
  answeredAt: Date | null;
  endedAt: Date | null;
  onHoldSince: Date | null;
};

export function toCallerCallResponse(c: CallSessionSummary): CallerCallResponse {
  return {
    uuid: c.uuid,
    status: c.status,
    callReason: c.callReason,
    verificationStatus: c.verificationStatus,
    queuedAt: c.queuedAt,
    answeredAt: c.answeredAt,
    endedAt: c.endedAt,
    onHoldSince: c.heldAt,
  };
}


export type ShareLocationResponse = { sharedAt: Date };

export function toShareLocationResponse(r: { sharedAt: Date }): ShareLocationResponse {
  return { sharedAt: r.sharedAt };
}

export type QueuePositionResponse = { status: CallStatus; position: number | null };

export function toQueuePositionResponse(q: QueuePosition): QueuePositionResponse {
  return { status: q.status, position: q.position };
}

export type CallEventResponse = {
  type: string;
  actorType: CallEventView["actorType"];
  actorId: number | null;
  detail: string | null;
  occurredAt: Date;
};

export function toCallEventResponse(e: CallEventView): CallEventResponse {
  return { type: e.type, actorType: e.actorType, actorId: e.actorId, detail: e.detail, occurredAt: e.occurredAt };
}

/** The answers themselves are never echoed back. */
export type VerificationResponse = {
  match: boolean;
  verificationStatus: VerificationStatus;
  attemptsLeft: number;
  customer: CustomerResponse | null;
};

export function toVerificationResponse(v: VerificationOutcome): VerificationResponse {
  return {
    match: v.match,
    verificationStatus: v.verificationStatus,
    attemptsLeft: v.attemptsLeft,
    customer: v.customer ? toCustomerResponse(v.customer) : null,
  };
}

/** For the assigned agent's screen only. The account number or card digits are never echoed back. */
export type TransactionCheckResponse = {
  match: boolean;
  verificationStatus: VerificationStatus;
  attemptsLeft: number;
  transactions: TransactionSummary[] | null;
};

export function toTransactionCheckResponse(t: TransactionCheckOutcome): TransactionCheckResponse {
  return {
    match: t.match,
    verificationStatus: t.verificationStatus,
    attemptsLeft: t.attemptsLeft,
    transactions:
      t.transactions?.map(({ occurredAt, amount, direction, type, counterparty }) => ({ occurredAt, amount, direction, type, counterparty })) ?? null,
  };
}

export type TransactionDecisionResponse = { transactionCheckPassed: boolean; verificationStatus: VerificationStatus; attemptsLeft: number };

export function toTransactionDecisionResponse(d: TransactionDecisionOutcome): TransactionDecisionResponse {
  return { transactionCheckPassed: d.transactionCheckPassed, verificationStatus: d.verificationStatus, attemptsLeft: d.attemptsLeft };
}

/** Only masked numbers leave the API; whatever else core banking adds stays inside. */
export type CardResponse = {
  id: number;
  cardType: string;
  maskedNumber: string;
  status: string;
  maskedAccountNumber: string;
};

export function toCardResponse(c: CardSummary): CardResponse {
  return {
    id: c.id,
    cardType: c.cardType,
    maskedNumber: c.maskedNumber,
    status: c.status,
    maskedAccountNumber: c.maskedAccountNumber,
  };
}

export type CardBlockedResponse = { cardId: number; blockRef: string; blockedAt: Date };

export function toCardBlockedResponse(b: CardBlocked): CardBlockedResponse {
  return { cardId: b.cardId, blockRef: b.blockRef, blockedAt: b.blockedAt };
}

// ---- Realtime (docs/realtime-api.md)

/** Everything a client needs to join one call's realtime side. `callToken` and the TURN credential are secrets: responses carrying them are `no-store`. */
export type SessionResponse = {
  callToken: string;
  expiresAt: Date;
  signalingPath: string;
  iceServers: { urls: string[]; username: string; credential: string }[];
  iceExpiresAt: Date;
  reconnect: { graceSec: number; retryDelaysMs: number[] };
};

export function toSessionResponse(s: RealtimeSession): SessionResponse {
  return {
    callToken: s.callToken,
    expiresAt: s.expiresAt,
    signalingPath: s.signalingPath,
    iceServers: s.iceServers.map(({ urls, username, credential }) => ({ urls, username, credential })),
    iceExpiresAt: s.iceExpiresAt,
    reconnect: { graceSec: s.reconnect.graceSec, retryDelaysMs: [...s.reconnect.retryDelaysMs] },
  };
}

export type TurnCredentialsResponse = Pick<SessionResponse, "iceServers" | "iceExpiresAt">;

export function toTurnCredentialsResponse(c: IceCredentials): TurnCredentialsResponse {
  return { iceServers: c.iceServers.map(({ urls, username, credential }) => ({ urls, username, credential })), iceExpiresAt: c.iceExpiresAt };
}

/** The `incoming_call` event: the screen-pop of a ringing call (staff view, so `toCallResponse`). */
export type IncomingCallResponse = {
  call: CallResponse;
  context: IncomingCall["context"];
  priority: boolean;
  customer: IncomingCall["customer"];
  ringExpiresAt: Date;
};

export function toIncomingCallResponse(i: AgentIncomingCall): IncomingCallResponse {
  return { call: toCallResponse(i.call), context: i.context, priority: i.priority, customer: i.customer, ringExpiresAt: i.ringExpiresAt };
}
