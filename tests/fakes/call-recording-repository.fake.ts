import { CallRecording, type RecordingAccessEntry, type RecordingAccessView, type RecordingSummary } from "../../src/entities/recording/call-recording.entity";
import type { CallRecordingRepository, ListRecordingsParams } from "../../src/repositories/call-recordings.repo";
import type { Tx } from "../../src/repositories/types";
import { conflict } from "../../src/shared/app-error";
import type { Page } from "../../src/shared/page";

/** In-memory stand-in for the Oracle callRecordingRepository, with pk_call_recording, uq_racc_token_action and the purge condition. */
export class FakeCallRecordingRepository implements CallRecordingRepository {
  rows = new Map<number, CallRecording>();
  accesses: RecordingAccessEntry[] = [];
  /** Summaries the read side returns; tests fill them (the real one joins CALL_SESSION and STAFF_USER). */
  summaries: RecordingSummary[] = [];
  accessViews: RecordingAccessView[] = [];
  /** How to take back each write, newest last. The fake transaction runs these on rollback. */
  undo: (() => void)[] = [];

  async save(_tx: Tx, recording: CallRecording): Promise<void> {
    const s = recording.snapshot();
    const stored = this.rows.get(s.callId);
    if (s.createdAt === null) {
      if (stored) throw conflict("This call already has a recording");
      this.rows.set(s.callId, CallRecording.restore({ ...s, createdAt: new Date(0) }));
      this.undo.push(() => void this.rows.delete(s.callId));
      return;
    }
    if (!stored || stored.isPurged) throw conflict("The recording was changed by another request");
    this.rows.set(s.callId, CallRecording.restore(s));
    this.undo.push(() => void this.rows.set(s.callId, stored));
  }

  async findByCallId(_tx: Tx, callId: number): Promise<CallRecording | null> {
    const stored = this.rows.get(callId);
    return stored ? CallRecording.restore(stored.snapshot()) : null;
  }

  async appendAccess(_tx: Tx, access: RecordingAccessEntry): Promise<boolean> {
    if (this.accesses.some((a) => a.tokenId === access.tokenId && a.action === access.action)) return false;
    this.accesses.push(access);
    this.undo.push(() => void (this.accesses = this.accesses.filter((a) => a !== access)));
    return true;
  }

  async findExpired(_tx: Tx, now: Date, limit: number): Promise<CallRecording[]> {
    return [...this.rows.values()]
      .filter((r) => !r.isPurged && r.snapshot().retainUntil.getTime() <= now.getTime())
      .slice(0, limit)
      .map((r) => CallRecording.restore(r.snapshot()));
  }

  async findSummaryByCallUuid(uuid: string): Promise<RecordingSummary | null> {
    return this.summaries.find((s) => s.callUuid === uuid) ?? null;
  }

  async list({ from, to, agentId, includePurged, page, pageSize }: ListRecordingsParams): Promise<Page<RecordingSummary>> {
    const all = this.summaries
      .filter((s) => (!from || s.startedAt >= from) && (!to || s.startedAt < to) && (agentId === null || s.agentId === agentId) && (includePurged || s.purgedAt === null))
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
    return { items: all.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: all.length };
  }

  async listAccess(_callUuid: string, { page, pageSize }: { page: number; pageSize: number }): Promise<Page<RecordingAccessView>> {
    return { items: this.accessViews.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: this.accessViews.length };
  }
}
