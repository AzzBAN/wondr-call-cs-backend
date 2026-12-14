import type { CallReason, ConsentDecision, VerificationStatus } from "../call/call-session.entity";
import { InvalidRecordingInput, RecordingAlreadyPurged, RecordingNotExpired, RecordingWithoutConsent } from "./recording.errors";

// Table CALL_RECORDING (PRD §6.3 + V6). One row per recorded call; the audio itself lives in object storage.
// The row stays after the object is purged: it is the proof that a recording existed and was deleted on schedule.

export const RECORDING_MIME_TYPES = ["audio/ogg;codecs=opus"] as const;
export type RecordingMimeType = (typeof RECORDING_MIME_TYPES)[number];

const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/;
/** recordings/<yyyy>/<mm>/<callUuid>[-<epoch ms>].ogg.enc, as RecordingStorage.put() names it. */
const STORAGE_PATH_PATTERN = /^recordings\/\d{4}\/\d{2}\/[0-9A-Za-z-]{1,26}(?:-\d{1,15})?\.ogg\.enc$/;
const MAX_STORAGE_PATH = 500;
const MAX_RETENTION_DAYS = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The SFU measures the duration itself; allow it to differ from the wall clock window by rounding and start/stop latency. */
const DURATION_SLACK_SEC = 2;

export type CallRecordingState = {
  callId: number;
  consentId: number;
  storagePath: string;
  checksum: string;
  mimeType: RecordingMimeType;
  sizeBytes: number;
  durationSec: number;
  startedAt: Date;
  stoppedAt: Date;
  /** stoppedAt + retention days. */
  retainUntil: Date;
  /** Set once the object was deleted from storage. */
  purgedAt: Date | null;
  createdAt: Date | null; // null until saved
};

export type CreateCallRecordingInput = {
  callId: number;
  /** The call's recording consent row; only a GIVEN consent allows a recording to exist. */
  consent: { id: number; decision: ConsentDecision };
  storagePath: string;
  checksum: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  startedAt: Date;
  stoppedAt: Date;
  /** Integer 1 to 3650 (RECORDING_RETENTION_DAYS). */
  retentionDays: number;
};

export class CallRecording {
  private constructor(private state: CallRecordingState) {}

  static create(input: CreateCallRecordingInput): CallRecording {
    if (input.consent.decision !== "GIVEN") throw new RecordingWithoutConsent();
    if (!CHECKSUM_PATTERN.test(input.checksum)) throw new InvalidRecordingInput("checksum must be a lowercase SHA-256 hex digest");
    if (!(RECORDING_MIME_TYPES as readonly string[]).includes(input.mimeType)) throw new InvalidRecordingInput("mimeType is not supported");
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0 || input.sizeBytes >= 1e15) {
      throw new InvalidRecordingInput("sizeBytes must be a whole number from 1 to 999999999999999");
    }
    if (!(input.stoppedAt.getTime() > input.startedAt.getTime())) throw new InvalidRecordingInput("stoppedAt must be after startedAt");
    const windowSec = Math.ceil((input.stoppedAt.getTime() - input.startedAt.getTime()) / 1000);
    if (!Number.isInteger(input.durationSec) || input.durationSec < 1 || input.durationSec > windowSec + DURATION_SLACK_SEC) {
      throw new InvalidRecordingInput("durationSec must be a whole number of at least 1 and fit the recording window");
    }
    if (input.storagePath.length > MAX_STORAGE_PATH || !STORAGE_PATH_PATTERN.test(input.storagePath)) {
      throw new InvalidRecordingInput("storagePath is invalid");
    }
    if (!Number.isInteger(input.retentionDays) || input.retentionDays < 1 || input.retentionDays > MAX_RETENTION_DAYS) {
      throw new InvalidRecordingInput(`retentionDays must be a whole number from 1 to ${MAX_RETENTION_DAYS}`);
    }
    return new CallRecording({
      callId: input.callId,
      consentId: input.consent.id,
      storagePath: input.storagePath,
      checksum: input.checksum,
      mimeType: input.mimeType as RecordingMimeType,
      sizeBytes: input.sizeBytes,
      durationSec: input.durationSec,
      startedAt: input.startedAt,
      stoppedAt: input.stoppedAt,
      retainUntil: new Date(input.stoppedAt.getTime() + input.retentionDays * DAY_MS),
      purgedAt: null,
      createdAt: null,
    });
  }

  /** Rebuilds a stored recording. Only the repository calls this; nothing is validated. */
  static restore(state: CallRecordingState): CallRecording {
    return new CallRecording({ ...state });
  }

  get callId(): number {
    return this.state.callId;
  }

  get isPurged(): boolean {
    return this.state.purgedAt !== null;
  }

  /** The object was deleted from storage. Allowed once, and only after the retention period ended. */
  purge(now: Date): void {
    if (this.state.purgedAt !== null) throw new RecordingAlreadyPurged();
    if (now.getTime() < this.state.retainUntil.getTime()) throw new RecordingNotExpired();
    this.state.purgedAt = now;
  }

  snapshot(): Readonly<CallRecordingState> {
    return { ...this.state };
  }
}

// =============================================================================
// Plain shapes (repository read side and access audit; never entities)
// =============================================================================

export const RECORDING_ACCESS_ACTIONS = ["ISSUED", "STREAMED"] as const;
export type RecordingAccessAction = (typeof RECORDING_ACCESS_ACTIONS)[number];

/** One RECORDING_ACCESS row to append: who got a playback token (ISSUED) or streamed the audio (STREAMED). */
export type RecordingAccessEntry = {
  callId: number;
  staffId: number;
  action: RecordingAccessAction;
  /** jti of the recording token: STREAMED is logged once per token. */
  tokenId: string;
  clientIp: string | null;
  userAgent: string | null;
  at: Date;
};

/** A recording for the QA screens. No storage path or checksum: they never leave the backend. */
export type RecordingSummary = {
  callId: number;
  callUuid: string;
  agentId: number | null;
  agentName: string | null;
  callReason: CallReason;
  verificationStatus: VerificationStatus;
  consentTextVersion: string;
  mimeType: RecordingMimeType;
  sizeBytes: number;
  durationSec: number;
  startedAt: Date;
  stoppedAt: Date;
  retainUntil: Date;
  purgedAt: Date | null;
};

export type RecordingAccessView = {
  staffId: number;
  staffName: string;
  action: RecordingAccessAction;
  clientIp: string | null;
  userAgent: string | null;
  occurredAt: Date;
};
