import z from "zod";
import type { CallReason, VerificationStatus } from "../entities/call/call-session.entity";
import type { CallEventType } from "../entities/call/call-session.events";
import type { RecordingAccessAction, RecordingMimeType } from "../entities/recording/call-recording.entity";
import type { StoredRecording, CallRecordingSummary, RecordingAccessSummary, RecordingDetail } from "../use-cases/recording.use-cases";

// HTTP shapes of the recording routes. The bucket layout (storage path, checksum) never leaves the backend,
// except `storagePath` in the answer to the SFU's own upload.

// ---- Requests

export const ListRecordingsQuery = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  agentId: z.coerce.number().int().positive().optional(),
  includePurged: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .default(false),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListRecordingsQuery = z.infer<typeof ListRecordingsQuery>;

export const ListRecordingAccessQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListRecordingAccessQuery = z.infer<typeof ListRecordingAccessQuery>;

const isoInstant = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/, "must be an ISO-8601 UTC instant")
  .transform((v) => new Date(v))
  .refine((d) => !Number.isNaN(d.getTime()), "must be a real instant");

/** The `X-Recording-*` headers of the SFU's upload (lower-case names, as Node delivers them). */
export const IngestRecordingHeaders = z.object({
  "x-recording-consent-id": z.coerce.number().int().positive(),
  "x-recording-started-at": isoInstant,
  "x-recording-stopped-at": isoInstant,
  "x-recording-duration-sec": z.coerce.number().int().min(1),
  "x-recording-sha256": z.string().trim().regex(/^[0-9a-f]{64}$/, "must be 64 lower-case hex characters"),
  "x-recording-truncated": z.literal("1").optional(),
});
export type IngestRecordingHeaders = z.infer<typeof IngestRecordingHeaders>;

export const RecordingFailedBody = z.object({
  consentId: z.number().int().positive(),
  result: z.enum(["EMPTY", "FAILED"]),
  reason: z.string().trim().max(200),
});
export type RecordingFailedBody = z.infer<typeof RecordingFailedBody>;

// ---- Responses

export type RecordingResponse = {
  callUuid: string;
  agentId: number | null;
  agentName: string | null;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  consentTextVersion: string;
  mimeType: RecordingMimeType;
  sizeBytes: number;
  durationSec: number;
  startedAt: string;
  stoppedAt: string;
  retainUntil: string;
  purgedAt: string | null;
};

export const toRecordingResponse = (r: CallRecordingSummary): RecordingResponse => ({
  callUuid: r.callUuid,
  agentId: r.agentId,
  agentName: r.agentName,
  callReason: r.callReason,
  verificationStatus: r.verificationStatus,
  consentTextVersion: r.consentTextVersion,
  mimeType: r.mimeType,
  sizeBytes: r.sizeBytes,
  durationSec: r.durationSec,
  startedAt: r.startedAt.toISOString(),
  stoppedAt: r.stoppedAt.toISOString(),
  retainUntil: r.retainUntil.toISOString(),
  purgedAt: r.purgedAt?.toISOString() ?? null,
});

export type RecordingDetailResponse = {
  recording: RecordingResponse;
  consent: { textVersion: string; textHash: string; decidedAt: string };
  timeline: { type: CallEventType; actorType: string; offsetSec: number; detail: string | null }[];
};

export const toRecordingDetailResponse = (d: RecordingDetail): RecordingDetailResponse => ({
  recording: toRecordingResponse(d.recording),
  consent: { textVersion: d.consent.textVersion, textHash: d.consent.textHash, decidedAt: d.consent.decidedAt.toISOString() },
  timeline: d.timeline.map((e) => ({ type: e.type, actorType: e.actorType, offsetSec: e.offsetSec, detail: e.detail })),
});

export type RecordingAccessResponse = {
  action: RecordingAccessAction;
  staffId: number;
  staffName: string;
  clientIp: string | null;
  userAgent: string | null;
  createdAt: string;
};

export const toRecordingAccessResponse = (a: RecordingAccessSummary): RecordingAccessResponse => ({
  action: a.action,
  staffId: a.staffId,
  staffName: a.staffName,
  clientIp: a.clientIp,
  userAgent: a.userAgent,
  createdAt: a.occurredAt.toISOString(),
});

export const toPlaybackUrlResponse = (p: { url: string; expiresAt: Date }) => ({ url: p.url, expiresAt: p.expiresAt.toISOString() });

/** What the SFU gets back for its upload. */
export const toStoredRecordingResponse = (r: StoredRecording) => ({
  callUuid: r.callUuid,
  storagePath: r.storagePath,
  sizeBytes: r.sizeBytes,
  durationSec: r.durationSec,
});
