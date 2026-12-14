import { createHash, randomUUID } from "node:crypto";
import { CallUuid, type CallSessionSummary } from "../entities/call/call-session.entity";
import type { CallEventType } from "../entities/call/call-session.events";
import { CallRecording, type RecordingAccessView, type RecordingSummary } from "../entities/recording/call-recording.entity";
import type { MediaServerClient } from "../gateways/media-server/media-server.client";
import type { RecordingStorage } from "../gateways/recording-storage/recording-storage";
import type { CallRecordingRepository, ListRecordingsParams } from "../repositories/call-recordings.repo";
import type { CallSessionRepository } from "../repositories/call-sessions.repo";
import type { RecordingConsentRepository } from "../repositories/recording-consents.repo";
import type { Transaction } from "../repositories/types";
import { AppError, badRequest, conflict, gone, notFound } from "../shared/app-error";
import { logger } from "../shared/logger";
import type { Page } from "../shared/page";
import type { TokenService } from "../shared/tokens";
import type { AppEventBus } from "./app-events";
import { isConflictError, makeUnitOfWork, saveCall } from "./unit-of-work";

// =============================================================================
// Types
// =============================================================================

/** A recording on the QA screens. No storage path or checksum: they never leave the backend. */
export type CallRecordingSummary = RecordingSummary;
export type RecordingAccessSummary = RecordingAccessView;
export type ListRecordingsInput = ListRecordingsParams;

/** What the SFU delivers (POST /internal/sfu/recordings/:callUuid, R-PF3). */
export type IngestRecordingInput = {
  callUuid: string;
  /** X-Recording-Consent-Id: the consent the SFU was armed with. */
  consentId: number;
  /** The plain Ogg Opus file. */
  body: Uint8Array;
  mimeType: string;
  /** X-Recording-Sha256: lowercase hex SHA-256 of `body`. */
  sha256: string;
  startedAt: Date;
  stoppedAt: Date;
  durationSec: number;
  /** X-Recording-Truncated: the SFU stopped at its maximum length. */
  truncated: boolean;
};

/** What the SFU gets back. `storagePath` is internal (the SFU is inside the media zone); QA screens never see it. */
export type StoredRecording = {
  callUuid: string;
  storagePath: string;
  sizeBytes: number;
  durationSec: number;
  startedAt: Date;
  stoppedAt: Date;
  retainUntil: Date;
};

/** `created` false = the same file was already stored (an SFU retry): the route answers 200 instead of 201 (R-PF4). */
export type IngestRecordingResult = { recording: StoredRecording; created: boolean };

/** One CALL_EVENT on the player's timeline. `offsetSec` is from the recording's start (negative = before it). */
export type RecordingTimelineEntry = {
  type: CallEventType;
  actorType: string;
  actorId: number | null;
  detail: string | null;
  occurredAt: Date;
  offsetSec: number;
};

/** The synchronized player: metadata, the call it belongs to, the consent proof and the call's events. */
export type RecordingDetail = {
  recording: CallRecordingSummary;
  call: CallSessionSummary;
  consent: { textVersion: string; textHash: string; decidedAt: Date };
  timeline: RecordingTimelineEntry[];
};

export interface RecordingUseCases {
  /**
   * Arms SFU recording for a call whose caller just gave consent (post-commit hook), or again after the SFU lost the room.
   * No-op when recording is disabled, the call is not ONGOING, or there is no GIVEN consent. On SFU success commits
   * RECORDING_STARTED (only while the recording is not already active). SFU failures are logged and retried by the
   * sweep; they never fail the call. Never throws.
   */
  armRecording(input: { callUuid: string }): Promise<void>;
  /**
   * SFU webhook: checks consent, encrypts + stores the file, then CALL_RECORDING + RECORDING_STOPPED in one TX.
   * Idempotent: the same file again returns `created: false`; a different one is a 409.
   */
  ingestRecording(input: IngestRecordingInput): Promise<IngestRecordingResult>;
  /** SFU webhook for an empty or failed recording: RECORDING_STOPPED with result EMPTY/FAILED. Idempotent. */
  markRecordingFailed(input: { callUuid: string; consentId: number; result: "EMPTY" | "FAILED"; reason: string }): Promise<void>;
  /** QA list (SUPERVISOR, ADMIN). Purged recordings are listed only with `includePurged`. */
  listRecordings(input: ListRecordingsInput): Promise<Page<CallRecordingSummary>>;
  /** Metadata + the call's events with `offsetSec` from started_at, for the synchronized player (SUPERVISOR, ADMIN). 404 when none. */
  getRecording(input: { callUuid: string }): Promise<RecordingDetail>;
  /** Who issued and streamed this recording, newest first (SUPERVISOR, ADMIN). */
  listRecordingAccess(input: { callUuid: string; page: number; pageSize: number }): Promise<Page<RecordingAccessSummary>>;
  /** Writes RECORDING_ACCESS(ISSUED) and returns a 5-minute playback URL (SUPERVISOR). 410 when purged. */
  issuePlaybackUrl(input: { callUuid: string; staffId: number; clientIp: string | null; userAgent: string | null }): Promise<{ url: string; expiresAt: Date }>;
  /** Token already verified by the policy: logs STREAMED once per token, returns the decrypted bytes and the checksum check. 410 when purged. */
  streamRecording(input: { callUuid: string; staffId: number; tokenId: string; clientIp: string | null; userAgent: string | null }): Promise<{ bytes: Uint8Array; mimeType: string }>;
  /**
   * Sweep: ONGOING calls with GIVEN consent but no RECORDING_STARTED for > 10 s → armRecording again (bounded per
   * tick; the tick stops at the first SFU failure, so a down SFU costs one timeout per tick). Returns the calls tried.
   */
  rearmStuckRecordings(): Promise<number>;
  /**
   * Sweep (R2): deletes objects whose retain_until has passed, then marks them purged. At most `limit` per tick; the
   * tick stops at the first storage failure. Runs whenever S3 is configured, even with RECORDING_ENABLED=false.
   */
  purgeExpiredRecordings(input: { limit: number }): Promise<number>;
}

export type RecordingUseCaseDeps = {
  callSessionRepository: Pick<
    CallSessionRepository,
    "findByUuid" | "save" | "findSummaryByUuid" | "listEvents" | "findRecordingFlag" | "listUnarmedRecordings" | "findUuidById"
  >;
  callRecordingRepository: CallRecordingRepository;
  recordingConsentRepository: Pick<RecordingConsentRepository, "findGivenConsent" | "findConsentProof">;
  mediaServer: Pick<MediaServerClient, "openRoom" | "startRecording" | "stopRecording">;
  storage: Pick<RecordingStorage, "put" | "get" | "delete">;
  /**
   * Deletes expired objects for the retention sweep. Present whenever S3 is configured, also while recording is
   * disabled (retention must keep running for what was recorded before). null: no S3 configuration at all.
   */
  purgeStorage: Pick<RecordingStorage, "delete"> | null;
  tokens: Pick<TokenService, "issueRecordingToken">;
  transaction: Transaction;
  clock: () => Date;
  bus: AppEventBus;
  /** RECORDING_ENABLED. false: no arming, no re-arm sweep, no playback (503); consent is still stored, retention still runs. */
  enabled: boolean;
  /** RECORDING_RETENTION_DAYS (1–3650): retain_until = stopped_at + this, fixed when stored. */
  retentionDays: number;
  /** RECORDING_MAX_BYTES: a bigger file is a 413. */
  maxBytes: number;
  /** Audit id of a playback token (jti). */
  newTokenId?: () => string;
};

/** A consent this old without RECORDING_STARTED means arming failed (or never ran): the sweep tries again. */
export const REARM_AFTER_MS = 10_000;
/** Calls re-armed per sweep tick at most. */
export const REARM_BATCH = 20;
/** Where the browser fetches the audio (`<audio src>` cannot send a header, so the token rides in the query). */
export const playbackPath = (callUuid: string, token: string) => `/api/recordings/${encodeURIComponent(callUuid)}/audio?token=${encodeURIComponent(token)}`;

/** What one arming attempt did: SFU_FAILED stops the re-arm sweep for this tick. */
type ArmOutcome = "DONE" | "SKIPPED" | "SFU_FAILED" | "FAILED";

/** The call row changed while the recording was being saved: transient, never a 409 to the SFU. */
class CallChangedMeanwhile extends Error {}

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** What a failure log line may say: the error code and message only (never causes, which can carry keys or URLs). */
function describe(err: unknown): string {
  if (err instanceof AppError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.name : "error";
}

/** The SFU's reason goes into CALL_EVENT.detail, which staff see: plain words only, never a path or a URL. */
function safeReason(reason: string): string {
  return reason
    .replace(/[^0-9A-Za-z _.,:=-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

// =============================================================================
// Use cases
// =============================================================================

export function makeRecordingUseCases({
  callSessionRepository,
  callRecordingRepository,
  recordingConsentRepository,
  mediaServer,
  storage,
  tokens,
  transaction,
  clock,
  bus,
  enabled,
  purgeStorage,
  retentionDays,
  maxBytes,
  newTokenId = randomUUID,
}: RecordingUseCaseDeps): RecordingUseCases {
  const unitOfWork = makeUnitOfWork({ transaction, bus, dispatch: undefined });

  /**
   * One arming at a time per call in this process: the consent hook, a recreated room and the sweep can ask at
   * once, and RECORDING_STARTED must be written once.
   */
  const arming = new Map<string, Promise<ArmOutcome>>();

  async function arm(callUuid: string): Promise<ArmOutcome> {
    // 1. Read: still ONGOING, and the caller said GIVEN (the SFU is told which consent it records for).
    const call = await callSessionRepository.findSummaryByUuid(callUuid);
    if (!call || call.status !== "ONGOING") return "SKIPPED";
    const consent = await recordingConsentRepository.findGivenConsent(null, call.id);
    if (!consent) return "SKIPPED";
    // A file is already stored for this call: arming again would only produce a second one (pk_call_recording).
    if (await callRecordingRepository.findSummaryByCallUuid(callUuid)) return "SKIPPED";

    // 2. The SFU, outside any transaction. openRoom is idempotent; the room may not exist yet.
    try {
      await mediaServer.openRoom(callUuid);
      await mediaServer.startRecording(callUuid, consent.id);
    } catch (err) {
      logger.warn(`Arming the recording of call ${callUuid} failed, the sweep retries (${describe(err)})`);
      return "SFU_FAILED";
    }

    // 3. Commit RECORDING_STARTED, but only while the call is still ONGOING and not already marked as recording.
    let ongoing: boolean;
    try {
      ongoing = await unitOfWork.run(async (tx, unit) => {
        const fresh = await callSessionRepository.findByUuid(tx, CallUuid.of(callUuid));
        if (!fresh || fresh.status !== "ONGOING") return false;
        if ((await callSessionRepository.findRecordingFlag(callUuid)).active) return true;
        fresh.recordRecordingStarted(clock());
        await saveCall(tx, unit, callSessionRepository, fresh);
        return true;
      });
    } catch (err) {
      logger.warn(`Recording RECORDING_STARTED for call ${callUuid} failed (${describe(err)})`);
      // Still ONGOING: the sweep finds it without RECORDING_STARTED and arms again (the SFU keeps recording meanwhile).
      // Unknown (the read fails too): keep recording. Disarming a live call would split it into two files.
      const latest = await callSessionRepository.findSummaryByUuid(callUuid).then(
        (summary) => ({ known: true as const, summary }),
        () => ({ known: false as const, summary: null }),
      );
      ongoing = !latest.known || latest.summary?.status === "ONGOING";
    }

    // The call ended between the SFU arm and the commit: disarm, so no file exists without RECORDING_STARTED.
    if (!ongoing) {
      try {
        await mediaServer.stopRecording(callUuid);
      } catch (err) {
        logger.warn(`Disarming the recording of ended call ${callUuid} failed (${describe(err)})`);
      }
    }
    return "DONE";
  }

  /** Never rejects. */
  async function serialArm(callUuid: string): Promise<ArmOutcome> {
    const previous = arming.get(callUuid) ?? Promise.resolve<ArmOutcome>("SKIPPED");
    const run = previous
      .then(() => arm(callUuid))
      .catch((err: unknown): ArmOutcome => {
        logger.warn(`Arming the recording of call ${callUuid} failed (${describe(err)})`);
        return "FAILED";
      });
    arming.set(callUuid, run);
    try {
      return await run;
    } finally {
      if (arming.get(callUuid) === run) arming.delete(callUuid);
    }
  }

  async function armRecording({ callUuid }: { callUuid: string }): Promise<void> {
    if (!enabled) return;
    await serialArm(callUuid);
  }

  /** The recording row and its call id, after checking the call and that `consentId` is its GIVEN consent. */
  async function checkIngest(callUuid: string, consentId: number): Promise<{ callId: number; existing: CallRecording | null }> {
    return transaction(async (tx) => {
      const call = await callSessionRepository.findByUuid(tx, CallUuid.of(callUuid));
      if (!call) throw notFound("Call not found");
      const consent = await recordingConsentRepository.findGivenConsent(tx, call.id!);
      if (!consent || consent.id !== consentId) throw conflict("The recording does not match the call's recording consent");
      return { callId: call.id!, existing: await callRecordingRepository.findByCallId(tx, call.id!) };
    });
  }

  function toStored(callUuid: string, recording: CallRecording): StoredRecording {
    const s = recording.snapshot();
    return {
      callUuid,
      storagePath: s.storagePath,
      sizeBytes: s.sizeBytes,
      durationSec: s.durationSec,
      startedAt: s.startedAt,
      stoppedAt: s.stoppedAt,
      retainUntil: s.retainUntil,
    };
  }

  /** The same file again (an SFU retry) is fine; another file for the same call is not. */
  function duplicateOf(callUuid: string, existing: CallRecording, checksum: string): IngestRecordingResult {
    if (existing.snapshot().checksum !== checksum) throw conflict("This call already has a different recording");
    return { recording: toStored(callUuid, existing), created: false };
  }

  async function loadSummary(callUuid: string): Promise<CallRecordingSummary> {
    const summary = await callRecordingRepository.findSummaryByCallUuid(CallUuid.of(callUuid).value);
    if (!summary) throw notFound("Recording not found");
    return summary;
  }

  const useCases: RecordingUseCases = {
    armRecording,

    async ingestRecording({ callUuid, consentId, body, mimeType, sha256, startedAt, stoppedAt, durationSec, truncated }) {
      const checksum = sha256.trim().toLowerCase();

      // 1 + 2. The call, its GIVEN consent, and an earlier delivery of this recording.
      const { callId, existing } = await checkIngest(callUuid, consentId);
      if (existing) return duplicateOf(callUuid, existing, checksum);

      // 3. The file is what the SFU says it is, and not too big.
      if (body.byteLength > maxBytes) throw new AppError("PAYLOAD_TOO_LARGE", "The recording is larger than RECORDING_MAX_BYTES");
      if (sha256Hex(body) !== checksum) throw badRequest("The recording does not match its X-Recording-Sha256 checksum");

      // 4. Encrypt + store, outside the transaction.
      const { storagePath } = await storage.put({ callUuid, startedAt, plain: body });

      // 5. CALL_RECORDING + RECORDING_STOPPED in one transaction.
      const commit = () =>
        unitOfWork.run(async (tx, unit) => {
          const call = await callSessionRepository.findByUuid(tx, CallUuid.of(callUuid));
          if (!call) throw notFound("Call not found");
          const consent = await recordingConsentRepository.findGivenConsent(tx, call.id!);
          if (!consent || consent.id !== consentId) throw conflict("The recording does not match the call's recording consent");
          const created = CallRecording.create({
            callId: call.id!,
            consent,
            storagePath,
            checksum,
            mimeType,
            sizeBytes: body.byteLength,
            durationSec,
            startedAt,
            stoppedAt,
            retentionDays,
          });
          // Never a path or key here: CALL_EVENT.detail is shown to staff.
          call.recordRecordingStopped("STORED", `durationSec=${durationSec}${truncated ? ";truncated=1" : ""}`, clock());
          await callRecordingRepository.save(tx, created);
          try {
            await saveCall(tx, unit, callSessionRepository, call);
          } catch (err) {
            // The call row changed under us (e.g. the agent ended it just now): transient, see below.
            if (isConflictError(err)) throw new CallChangedMeanwhile();
            throw err;
          }
          return created;
        });
      try {
        let recording: CallRecording;
        try {
          recording = await commit();
        } catch (err) {
          // RECORDING_STOPPED is allowed in every status: reload the call and try once more.
          if (!(err instanceof CallChangedMeanwhile)) throw err;
          recording = await commit();
        }
        return { recording: toStored(callUuid, recording), created: true };
      } catch (err) {
        // Another delivery of the same recording may have committed meanwhile, with the same deterministic path:
        // its object must stay. Otherwise take ours back (best effort) and let the SFU retry.
        const kept = await transaction((tx) => callRecordingRepository.findByCallId(tx, callId)).then(
          (r) => ({ ok: true as const, recording: r }),
          () => ({ ok: false as const, recording: null }),
        );
        if (kept.recording && kept.recording.snapshot().storagePath === storagePath) {
          if (isConflictError(err) || err instanceof CallChangedMeanwhile) return duplicateOf(callUuid, kept.recording, checksum);
          throw err;
        }
        if (kept.ok) {
          await storage.delete(storagePath).catch((e: unknown) => logger.warn(`Removing the unsaved recording object of call ${callUuid} failed (${describe(e)})`));
        } else {
          logger.warn(`Recording of call ${callUuid} not saved; its object was kept because the database could not be checked`);
        }
        // Never a 409 for a transient conflict: the SFU treats 409 as final and would drop the audio. 503 = retry.
        if (err instanceof CallChangedMeanwhile) throw new AppError("SERVICE_UNAVAILABLE", "The call changed while the recording was saved, retry");
        throw err;
      }
    },

    async markRecordingFailed({ callUuid, consentId, result, reason }) {
      await unitOfWork.run(async (tx, unit) => {
        const call = await callSessionRepository.findByUuid(tx, CallUuid.of(callUuid));
        if (!call) throw notFound("Call not found");
        const consent = await recordingConsentRepository.findGivenConsent(tx, call.id!);
        if (!consent || consent.id !== consentId) throw conflict("The report does not match the call's recording consent");
        // A file was stored after all, or this failure was already recorded (an SFU retry): nothing to do.
        if (await callRecordingRepository.findByCallId(tx, call.id!)) return;
        const last = (await callSessionRepository.listEvents(call.id!)).filter((e) => e.type === "RECORDING_STARTED" || e.type === "RECORDING_STOPPED").at(-1);
        if (last?.type === "RECORDING_STOPPED") return;
        const text = safeReason(reason);
        call.recordRecordingStopped(result, text ? `reason=${text}` : null, clock());
        await saveCall(tx, unit, callSessionRepository, call);
      });
    },

    listRecordings: (input) => callRecordingRepository.list(input),

    async getRecording({ callUuid }) {
      const recording = await loadSummary(callUuid);
      const [call, consent, events] = await Promise.all([
        callSessionRepository.findSummaryByUuid(recording.callUuid),
        recordingConsentRepository.findConsentProof(recording.callId),
        callSessionRepository.listEvents(recording.callId),
      ]);
      // Both are guaranteed by foreign keys (CALL_RECORDING → CALL_SESSION, RECORDING_CONSENT).
      if (!call || !consent) throw new AppError("INTERNAL_ERROR", "The recording's call or consent is missing");
      const start = recording.startedAt.getTime();
      return {
        recording,
        call,
        consent: { textVersion: consent.textVersion, textHash: consent.textHash, decidedAt: consent.decidedAt },
        timeline: events.map((e) => ({
          type: e.type,
          actorType: e.actorType,
          actorId: e.actorId,
          detail: e.detail,
          occurredAt: e.occurredAt,
          offsetSec: (e.occurredAt.getTime() - start) / 1000,
        })),
      };
    },

    listRecordingAccess: ({ callUuid, page, pageSize }) => callRecordingRepository.listAccess(CallUuid.of(callUuid).value, { page, pageSize }),

    async issuePlaybackUrl({ callUuid, staffId, clientIp, userAgent }) {
      // No storage to stream from: refuse before an ISSUED row says a token was handed out.
      if (!enabled) throw new AppError("SERVICE_UNAVAILABLE", "Call recording is disabled");
      const recording = await loadSummary(callUuid);
      if (recording.purgedAt !== null) throw gone("This recording was deleted at the end of its retention period");
      // Audit first: no token leaves the backend without its ISSUED row.
      const tokenId = newTokenId();
      await transaction((tx) => callRecordingRepository.appendAccess(tx, { callId: recording.callId, staffId, action: "ISSUED", tokenId, clientIp, userAgent, at: clock() }));
      const issued = await tokens.issueRecordingToken({ callUuid: recording.callUuid, staffId, tokenId });
      return { url: playbackPath(recording.callUuid, issued.token), expiresAt: issued.expiresAt };
    },

    async streamRecording({ callUuid, staffId, tokenId, clientIp, userAgent }) {
      if (!enabled) throw new AppError("SERVICE_UNAVAILABLE", "Call recording is disabled");
      const summary = await loadSummary(callUuid);
      if (summary.purgedAt !== null) throw gone("This recording was deleted at the end of its retention period");
      const recording = await transaction(async (tx) => {
        const found = await callRecordingRepository.findByCallId(tx, summary.callId);
        if (!found) throw notFound("Recording not found");
        if (found.isPurged) throw gone("This recording was deleted at the end of its retention period");
        // A player sends several Range requests per token: logged once (uq_racc_token_action).
        await callRecordingRepository.appendAccess(tx, { callId: summary.callId, staffId, action: "STREAMED", tokenId, clientIp, userAgent, at: clock() });
        return found.snapshot();
      });
      // Purged was checked above: storage is asked only for an object that must exist.
      const bytes = await storage.get({ callUuid: summary.callUuid, storagePath: recording.storagePath });
      if (sha256Hex(bytes) !== recording.checksum) {
        logger.error(`The recording of call ${summary.callUuid} failed its checksum check`);
        throw new AppError("INTERNAL_ERROR", "The recording failed its integrity check");
      }
      return { bytes, mimeType: recording.mimeType };
    },

    async rearmStuckRecordings() {
      if (!enabled) return 0;
      const uuids = await callSessionRepository.listUnarmedRecordings({ consentBefore: new Date(clock().getTime() - REARM_AFTER_MS), limit: REARM_BATCH });
      let tried = 0;
      for (const callUuid of uuids) {
        tried++;
        // The SFU is down (or timing out): one failure per tick is enough, the rest waits for the next tick.
        if ((await serialArm(callUuid)) === "SFU_FAILED") break;
      }
      if (tried > 0) logger.info(`Re-armed the recording of ${tried} call(s) without RECORDING_STARTED`);
      return tried;
    },

    async purgeExpiredRecordings({ limit }) {
      const now = clock();
      // (1) A short transaction picks the batch (SKIP LOCKED: two instances pick different rows).
      const expired = await transaction(async (tx) => (await callRecordingRepository.findExpired(tx, now, limit)).map((r) => r.snapshot()));
      if (expired.length === 0) return 0;
      if (!purgeStorage) {
        logger.warn(`${expired.length} recording(s) passed their retention but cannot be purged: no S3 storage is configured`);
        return 0;
      }
      const uuidOf = async (callId: number) => (await callSessionRepository.findUuidById(callId).catch(() => null)) ?? `id ${callId}`;
      const purged: string[] = [];
      for (const { callId, storagePath } of expired) {
        // (2) Outside any transaction: delete the object first (idempotent), so a row never says "purged" while audio exists.
        try {
          await purgeStorage.delete(storagePath);
        } catch (err) {
          // Storage is down or slow: stop this tick (each call may wait for the storage deadline), retry next tick.
          logger.warn(`Purging the recording object of call ${await uuidOf(callId)} failed, retried next tick (${describe(err)})`);
          break;
        }
        // (3) Mark it. If this fails, the next tick deletes again (a no-op) and marks it.
        try {
          const marked = await transaction(async (tx) => {
            const recording = await callRecordingRepository.findByCallId(tx, callId);
            if (!recording || recording.isPurged) return false;
            recording.purge(now);
            await callRecordingRepository.save(tx, recording);
            return true;
          });
          if (marked) purged.push(await uuidOf(callId));
        } catch (err) {
          if (!isConflictError(err)) logger.warn(`Marking the recording of call ${await uuidOf(callId)} purged failed, retried next tick (${describe(err)})`);
        }
      }
      if (purged.length > 0) logger.info(`Purged ${purged.length} expired recording(s): ${purged.join(", ")}`);
      return purged.length;
    },
  };
  return Object.freeze(useCases);
}
