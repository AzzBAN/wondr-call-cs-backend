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
import { CARD_BLOCK_REASONS, type CardSummary } from "../gateways/core-banking/core-banking.client";
import type { CardBlocked, QueuePosition, VerificationOutcome } from "../use-cases/call.use-cases";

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

export const StartCallBody = z.object({
  callReason: z.enum(CALL_REASONS),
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

export const BlockCardBody = z.object({
  reason: z.enum(CARD_BLOCK_REASONS),
});
export type BlockCardBody = z.infer<typeof BlockCardBody>;

export const ReportFraudBody = z.object({
  summary: z.string().trim().min(1).max(500),
});
export type ReportFraudBody = z.infer<typeof ReportFraudBody>;

// ---- Responses

/** For the staff dashboard. The internal row id stays inside; `uuid` is the public id. */
export type CallResponse = Omit<CallSessionSummary, "id">;

export function toCallResponse({ id: _id, ...rest }: CallSessionSummary): CallResponse {
  return rest;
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
  };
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
};

export function toVerificationResponse(v: VerificationOutcome): VerificationResponse {
  return { match: v.match, verificationStatus: v.verificationStatus, attemptsLeft: v.attemptsLeft };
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
