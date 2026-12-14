import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CallUuid, type ConsentDecision } from "../entities/call/call-session.entity";
import { RecordingConsent } from "../entities/consent/recording-consent.entity";
import type { CallSessionRepository } from "../repositories/call-sessions.repo";
import type { RecordingConsentRepository } from "../repositories/recording-consents.repo";
import type { Transaction } from "../repositories/types";
import { badRequest, conflict, notFound } from "../shared/app-error";
import { logger } from "../shared/logger";
import type { AppEventBus } from "./app-events";
import { makeUnitOfWork, saveCall } from "./unit-of-work";

// =============================================================================
// Types
// =============================================================================

/** What the caller's screen shows and signs (PRD §4.4.B). The nonce is for this prompt only. */
export type ConsentPrompt = { textVersion: string; textBody: string; textHash: string; nonce: string };

export type ConsentState = {
  /** null while undecided. */
  decision: ConsentDecision | null;
  /** Only while the call is ONGOING and undecided; otherwise null. */
  prompt: ConsentPrompt | null;
};

export type RecordConsentInput = {
  callUuid: string;
  /** From the call token: must be the call's caller device. */
  deviceId: string;
  decision: ConsentDecision;
  textVersion: string;
  nonce: string;
  deviceInfo: string | null;
  clientIp: string | null;
};

export interface ConsentUseCases {
  /** Where the consent stands for one call, and the prompt to show if the caller still has to answer. 404 when the call is unknown. */
  getConsentState(input: { callUuid: string }): Promise<ConsentState>;
  /**
   * "Tombol 1" (PRD §4.4.B): stores the decision with the text hash and the call's current verification status,
   * and the RECORDING_CONSENT_GIVEN/DECLINED event, in one transaction. A second decision is a 409. Declining
   * never ends the call. After the commit, a GIVEN decision asks `onConsentGiven` to arm the recording (not awaited:
   * the SFU never delays or fails the answer).
   */
  recordConsent(input: RecordConsentInput): Promise<{ decision: ConsentDecision }>;
}

export type ConsentUseCaseDeps = {
  callSessionRepository: CallSessionRepository;
  recordingConsentRepository: RecordingConsentRepository;
  transaction: Transaction;
  clock: () => Date;
  bus: AppEventBus;
  /** Secret for the nonces, from deriveConsentNonceKey(): never the same key material as the JWT key. */
  nonceKey: string;
  /** Called after a GIVEN decision committed (recordingUseCases.armRecording). Failures are logged, never thrown. */
  onConsentGiven?: (callUuid: string) => Promise<unknown>;
};

// =============================================================================
// Nonce: stateless, `<random>.<mac>`. The mac covers the random part, the call and the text version, so a
// nonce works only for the call and text it was issued for. Single use comes from the unique constraints
// uq_rconsent_call (one answer per call) and uq_rconsent_nonce.
// =============================================================================

const NONCE_RANDOM_BYTES = 12;
const NONCE_MAC_BYTES = 24;
const MAX_NONCE_LENGTH = 64;

/** Derives the nonce key from the application secret with a purpose of its own, so a leak of one is not a leak of the other. */
export function deriveConsentNonceKey(secret: string): string {
  return createHmac("sha256", secret).update("wondr-care/recording-consent-nonce/v1").digest("hex");
}

function mac(key: string, random: string, callUuid: string, textVersion: string): Buffer {
  return createHmac("sha256", key).update(`${random}\n${callUuid}\n${textVersion}`).digest().subarray(0, NONCE_MAC_BYTES);
}

function issueNonce(key: string, callUuid: string, textVersion: string): string {
  const random = randomBytes(NONCE_RANDOM_BYTES).toString("base64url");
  return `${random}.${mac(key, random, callUuid, textVersion).toString("base64url")}`;
}

/** Constant-time check that the server issued this nonce for this call and text version. */
function isValidNonce(key: string, nonce: string, callUuid: string, textVersion: string): boolean {
  if (nonce.length === 0 || nonce.length > MAX_NONCE_LENGTH) return false;
  const [random, presented, ...rest] = nonce.split(".");
  if (!random || !presented || rest.length > 0) return false;
  const given = Buffer.from(presented, "base64url");
  const expected = mac(key, random, callUuid, textVersion);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// =============================================================================
// Use cases
// =============================================================================

export function makeConsentUseCases({
  callSessionRepository,
  recordingConsentRepository,
  transaction,
  clock,
  bus,
  nonceKey,
  onConsentGiven,
}: ConsentUseCaseDeps): ConsentUseCases {
  const unitOfWork = makeUnitOfWork({ transaction, bus, dispatch: undefined });

  const useCases: ConsentUseCases = {
    async getConsentState({ callUuid }) {
      const call = await callSessionRepository.findSummaryByUuid(CallUuid.of(callUuid).value);
      if (!call) throw notFound("Call not found");

      const decision = await recordingConsentRepository.findDecisionByCallId(call.id);
      if (decision !== null || call.status !== "ONGOING") return { decision, prompt: null };

      const text = await recordingConsentRepository.findCurrentText(clock());
      if (!text) {
        logger.warn("No consent text is effective: the recording prompt cannot be shown");
        return { decision, prompt: null };
      }
      return {
        decision,
        prompt: { textVersion: text.version, textBody: text.textBody, textHash: text.textHash, nonce: issueNonce(nonceKey, call.uuid, text.version) },
      };
    },

    async recordConsent({ callUuid, deviceId, decision, textVersion, nonce, deviceInfo, clientIp }) {
      if (!isValidNonce(nonceKey, nonce, callUuid, textVersion)) throw badRequest("The consent nonce is not valid for this call");

      await unitOfWork.run(async (tx, unit) => {
        const now = clock();
        const call = await callSessionRepository.findByUuid(tx, CallUuid.of(callUuid));
        // Someone else's call looks like a missing one, like every caller action.
        if (!call || call.deviceId !== deviceId) throw notFound("Call not found");
        if (call.status !== "ONGOING") throw conflict("Recording consent can only be answered during an ongoing call");

        const text = await recordingConsentRepository.findTextByVersion(tx, textVersion);
        if (!text || text.effectiveFrom.getTime() > now.getTime()) throw badRequest("Unknown consent text version");
        if ((await recordingConsentRepository.findDecisionByCall(tx, call.id!)) !== null) throw conflict("Recording consent was already answered for this call");

        call.recordRecordingConsent(decision, text.version, now);
        const consent = RecordingConsent.record({
          callId: call.id!,
          textVersion: text.version,
          textHash: text.textHash,
          decision,
          verificationStatus: call.verificationStatus,
          nonce,
          deviceInfo,
          clientIp,
          now,
        });
        // Both rows or neither (PRD §4.4.B). Recording starts only after this commit (below).
        await saveCall(tx, unit, callSessionRepository, call);
        await recordingConsentRepository.save(tx, consent);
      });
      if (decision === "GIVEN" && onConsentGiven) {
        // Committed: now the SFU may be armed. Started, not awaited, so the caller's answer is never held up.
        const arm = async () => onConsentGiven(callUuid);
        void arm().catch((err: unknown) => logger.warn(`Arming the recording of call ${callUuid} after consent failed (${err instanceof Error ? err.name : "error"})`));
      }
      return { decision };
    },
  };
  return Object.freeze(useCases);
}
