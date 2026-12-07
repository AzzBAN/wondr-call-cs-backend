import {
  CallSession,
  CallUuid,
  isActive,
  isPriorityReason,
  toCallSessionSummary,
} from "../../src/entities/call/call-session.entity";
import type { CallEvent } from "../../src/entities/call/call-session.events";
import type {
  CallSessionRepository,
  ListCallSessionsParams,
  ListCustomerCallsParams,
} from "../../src/repositories/call-sessions.repo";
import type { Tx } from "../../src/repositories/types";
import { conflict } from "../../src/shared/app-error";

const DEFAULT_T0 = new Date("2026-12-02T08:00:00Z");

/** In-memory stand-in for the Oracle callSessionRepository, with the same conditional-update and dispatch semantics. */
export class FakeCallSessionRepository implements CallSessionRepository {
  rows = new Map<string, { call: CallSession; failed: number }>();
  events: { callId: number; event: CallEvent }[] = [];
  nextId = 1;
  /** Simulates another request modifying a call before save() runs. */
  conflictOnNextSave = false;

  async findByUuid(_tx: Tx, uuid: CallUuid) {
    const row = this.rows.get(uuid.value);
    return row ? CallSession.restore(row.call.snapshot(), row.failed) : null;
  }

  async findNextQueued(_tx: Tx) {
    const queued = [...this.rows.values()].filter(({ call }) => call.status === "QUEUED");
    queued.sort((a, b) => {
      const pa = isPriorityReason(a.call.callReason) ? 0 : 1;
      const pb = isPriorityReason(b.call.callReason) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const qa = a.call.snapshot().queuedAt.getTime();
      const qb = b.call.snapshot().queuedAt.getTime();
      if (qa !== qb) return qa - qb;
      return a.call.id! - b.call.id!;
    });
    const winner = queued[0];
    return winner ? CallSession.restore(winner.call.snapshot(), winner.failed) : null;
  }

  async findRingingSince(_tx: Tx, cutoff: Date) {
    const hits = [...this.rows.values()].filter(({ call }) => {
      if (call.status !== "RINGING") return false;
      const ringingEvents = this.events.filter((e) => e.callId === call.id && e.event.type === "RINGING");
      const latest = ringingEvents.reduce<Date | null>(
        (max, cur) => (!max || cur.event.occurredAt > max ? cur.event.occurredAt : max),
        null,
      );
      return latest !== null && latest.getTime() < cutoff.getTime();
    });
    hits.sort((a, b) => a.call.id! - b.call.id!);
    return hits.map(({ call, failed }) => CallSession.restore(call.snapshot(), failed));
  }

  async findQueuedSince(_tx: Tx, cutoff: Date) {
    const hits = [...this.rows.values()].filter(
      ({ call }) => call.status === "QUEUED" && call.snapshot().queuedAt.getTime() < cutoff.getTime(),
    );
    hits.sort((a, b) => {
      const diff = a.call.snapshot().queuedAt.getTime() - b.call.snapshot().queuedAt.getTime();
      return diff !== 0 ? diff : a.call.id! - b.call.id!;
    });
    return hits.map(({ call, failed }) => CallSession.restore(call.snapshot(), failed));
  }

  async hasActiveCall(_tx: Tx, { customerId, deviceId }: { customerId: number | null; deviceId: string }) {
    return [...this.rows.values()].some(
      ({ call }) =>
        isActive(call.status) && (call.deviceId === deviceId || (customerId !== null && call.customerId === customerId)),
    );
  }

  async save(_tx: Tx, call: CallSession) {
    if (this.conflictOnNextSave) {
      this.conflictOnNextSave = false;
      throw conflict("changed");
    }
    const loaded = call.loadedVersion;
    const stored = this.rows.get(call.uuid.value);
    if (loaded && (stored?.call.status !== loaded.status || stored.call.verificationStatus !== loaded.verificationStatus)) {
      throw conflict("changed");
    }
    const id = call.id ?? this.nextId++;
    for (const event of call.pullEvents()) this.events.push({ callId: id, event });
    call.markSaved(id);
    this.rows.set(call.uuid.value, {
      call: CallSession.restore(call.snapshot(), call.failedVerificationCount),
      failed: call.failedVerificationCount,
    });
  }

  async list({ status, page, pageSize }: ListCallSessionsParams) {
    const all = [...this.rows.values()]
      .filter(({ call }) => status === null || call.status === status)
      .sort((a, b) => b.call.snapshot().queuedAt.getTime() - a.call.snapshot().queuedAt.getTime() || b.call.id! - a.call.id!)
      .map(({ call }) => toCallSessionSummary(call));
    return {
      items: all.slice((page - 1) * pageSize, page * pageSize),
      page,
      pageSize,
      total: all.length,
    };
  }

  async listByCustomer({ customerId, from, to, page, pageSize }: ListCustomerCallsParams) {
    const all = [...this.rows.values()]
      .filter(({ call }) => {
        if (call.customerId !== customerId) return false;
        const q = call.snapshot().queuedAt;
        if (from && q < from) return false;
        if (to && q >= to) return false;
        return true;
      })
      .sort((a, b) => b.call.snapshot().queuedAt.getTime() - a.call.snapshot().queuedAt.getTime() || b.call.id! - a.call.id!)
      .map(({ call }) => toCallSessionSummary(call));
    return {
      items: all.slice((page - 1) * pageSize, page * pageSize),
      page,
      pageSize,
      total: all.length,
    };
  }

  async findSummaryByUuid(uuid: string) {
    const row = this.rows.get(uuid);
    return row ? toCallSessionSummary(row.call) : null;
  }

  async listEvents(callId: number) {
    return this.events
      .filter((e) => e.callId === callId)
      .map(({ event }) => ({
        type: event.type,
        actorType: event.actor.type,
        actorId: "id" in event.actor ? event.actor.id : null,
        detail: event.detail,
        occurredAt: event.occurredAt,
      }));
  }

  async queuePosition(callId: number) {
    const me = [...this.rows.values()].find(({ call }) => call.id === callId);
    if (!me) return 1;
    const mePrio = isPriorityReason(me.call.callReason) ? 0 : 1;
    const meQ = me.call.snapshot().queuedAt.getTime();
    let ahead = 0;
    for (const { call } of this.rows.values()) {
      if (call.status !== "QUEUED" || call.id === callId) continue;
      const p = isPriorityReason(call.callReason) ? 0 : 1;
      const q = call.snapshot().queuedAt.getTime();
      if (p < mePrio || (p === mePrio && (q < meQ || (q === meQ && call.id! < callId)))) ahead++;
    }
    return ahead + 1;
  }

  /** Simulates dispatch in isolated call tests without recording RINGING in `events`. */
  ring(uuid: string, agentId: number, at = DEFAULT_T0) {
    const row = this.rows.get(uuid)!;
    row.call.ring(agentId, at);
    row.call.pullEvents();
  }

  answered(uuid: string, agentId: number, at = DEFAULT_T0) {
    this.ring(uuid, agentId, at);
    this.rows.get(uuid)!.call.answer(agentId, at);
  }

  eventTypes() {
    return this.events.map((e) => e.event.type);
  }
}
