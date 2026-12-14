import type { ConsentDecision } from "../../src/entities/call/call-session.entity";
import type { ConsentText, RecordingConsent, RecordingConsentState } from "../../src/entities/consent/recording-consent.entity";
import type { RecordingConsentRepository } from "../../src/repositories/recording-consents.repo";
import type { Tx } from "../../src/repositories/types";
import { conflict } from "../../src/shared/app-error";

/** In-memory stand-in for the Oracle recordingConsentRepository, with uq_rconsent_call and uq_rconsent_nonce. */
export class FakeRecordingConsentRepository implements RecordingConsentRepository {
  texts: ConsentText[] = [];
  rows: RecordingConsentState[] = [];
  nextId = 1;
  /** How to take back each write, newest last. The fake transaction runs these on rollback. */
  undo: (() => void)[] = [];

  async findDecisionByCall(_tx: Tx, callId: number): Promise<ConsentDecision | null> {
    return this.findDecisionByCallId(callId);
  }

  async findTextByVersion(_tx: Tx, version: string): Promise<ConsentText | null> {
    return this.texts.find((t) => t.version === version) ?? null;
  }

  async save(_tx: Tx, consent: RecordingConsent): Promise<void> {
    const state = consent.snapshot();
    if (this.rows.some((r) => r.callId === state.callId || r.nonce === state.nonce)) {
      throw conflict("Recording consent was already answered for this call");
    }
    consent.markSaved(this.nextId++);
    const row = consent.snapshot();
    this.rows.push(row);
    this.undo.push(() => void (this.rows = this.rows.filter((r) => r !== row)));
  }

  async findGivenConsent(_tx: Tx | null, callId: number): Promise<{ id: number; decision: "GIVEN" } | null> {
    const row = this.rows.find((r) => r.callId === callId && r.decision === "GIVEN");
    return row ? { id: row.id!, decision: "GIVEN" } : null;
  }

  async findDecisionByCallId(callId: number): Promise<ConsentDecision | null> {
    return this.rows.find((r) => r.callId === callId)?.decision ?? null;
  }

  async findConsentProof(callId: number) {
    const row = this.rows.find((r) => r.callId === callId);
    return row ? { id: row.id!, decision: row.decision, textVersion: row.textVersion, textHash: row.textHash, decidedAt: row.createdAt } : null;
  }

  /** GIVEN consents with their time, for FakeCallSessionRepository.givenConsents. */
  givenConsents() {
    return this.rows.filter((r) => r.decision === "GIVEN").map((r) => ({ callId: r.callId, createdAt: r.createdAt }));
  }

  async findCurrentText(now: Date): Promise<ConsentText | null> {
    const effective = this.texts.filter((t) => t.effectiveFrom.getTime() <= now.getTime());
    effective.sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
    return effective[0] ?? null;
  }
}
