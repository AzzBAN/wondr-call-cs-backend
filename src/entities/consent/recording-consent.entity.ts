import { CONSENT_DECISIONS, type ConsentDecision, type VerificationStatus } from "../call/call-session.entity";
import { InvalidConsentInput } from "./consent.errors";

// Tables CONSENT_TEXT and RECORDING_CONSENT (PRD §6.3). Append-only audit data: a consent is never updated.

/** One versioned text the caller is asked to agree to. `textHash` is lowercase SHA-256 hex of `textBody`. */
export type ConsentText = {
  version: string;
  textBody: string;
  textHash: string;
  effectiveFrom: Date;
};

export type RecordingConsentState = {
  id: number | null; // null until saved
  callId: number;
  textVersion: string;
  textHash: string;
  decision: ConsentDecision;
  /** The call's verification status at the moment of the decision, as proof of who was asked. */
  verificationStatus: VerificationStatus;
  deviceInfo: string | null;
  clientIp: string | null;
  nonce: string;
  createdAt: Date;
};

export type RecordConsentInput = {
  callId: number;
  textVersion: string;
  textHash: string;
  decision: ConsentDecision;
  verificationStatus: VerificationStatus;
  nonce: string;
  deviceInfo?: string | null;
  clientIp?: string | null;
  now: Date;
};

const NONCE_PATTERN = /^[A-Za-z0-9._~-]{1,64}$/;
const MAX_DEVICE_INFO = 200;
const MAX_CLIENT_IP = 45; // an IPv6 address with an embedded IPv4 part

/** The caller's answer to the recording prompt ("Tombol 1"). One per call (uq_rconsent_call), one nonce each (uq_rconsent_nonce). */
export class RecordingConsent {
  private constructor(private state: RecordingConsentState) {}

  static record(input: RecordConsentInput): RecordingConsent {
    if (!CONSENT_DECISIONS.includes(input.decision)) throw new InvalidConsentInput("decision must be GIVEN or DECLINED");
    const textVersion = input.textVersion.trim();
    if (textVersion.length === 0 || textVersion.length > 20) throw new InvalidConsentInput("textVersion must be 1 to 20 characters");
    if (!/^[0-9a-f]{64}$/.test(input.textHash)) throw new InvalidConsentInput("textHash must be a lowercase SHA-256 hex digest");
    if (!NONCE_PATTERN.test(input.nonce)) throw new InvalidConsentInput("nonce is invalid");
    const clientIp = input.clientIp?.trim() || null;
    if (clientIp !== null && clientIp.length > MAX_CLIENT_IP) throw new InvalidConsentInput("clientIp is too long");
    // The user agent is only supporting evidence, so a long one is cut rather than refused.
    const deviceInfo = input.deviceInfo?.trim().slice(0, MAX_DEVICE_INFO) || null;

    return new RecordingConsent({
      id: null,
      callId: input.callId,
      textVersion,
      textHash: input.textHash,
      decision: input.decision,
      verificationStatus: input.verificationStatus,
      deviceInfo,
      clientIp,
      nonce: input.nonce,
      createdAt: input.now,
    });
  }

  get decision(): ConsentDecision {
    return this.state.decision;
  }

  snapshot(): Readonly<RecordingConsentState> {
    return { ...this.state };
  }

  /** The repository calls this after INSERT. */
  markSaved(id: number): void {
    this.state.id = id;
  }
}
