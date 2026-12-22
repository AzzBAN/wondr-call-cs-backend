import {
  CallSession,
  CallUuid,
  isActive,
  isPriorityReason,
  toCallSessionSummary,
} from "../../src/entities/call/call-session.entity";
import type { CallEvent } from "../../src/entities/call/call-session.events";
import type { CustomerSummary } from "../../src/entities/customer/customer.entity";
import type {
  ActiveCallRef,
  CallSessionRepository,
  ListCallSessionsParams,
  ListCustomerCallsParams,
  StaffCallSummary,
} from "../../src/repositories/call-sessions.repo";
import type { Tx } from "../../src/repositories/types";
import { conflict } from "../../src/shared/app-error";

const DEFAULT_T0 = new Date("2026-12-02T08:00:00Z");

/** What Oracle throws for a violated unique index (ux_call_active_*, uq_call_session_call_uuid). */
export const uniqueViolation = () => Object.assign(new Error("ORA-00001: unique constraint violated"), { errorNum: 1, code: "ORA-00001" });

/**
 * In-memory stand-in for the Oracle callSessionRepository, with the same semantics: conditional UPDATE of only
 * the changed columns (status, verification and agent must still match), and the unique indexes of a call id
 * and of one active call per device, customer and agent.
 */
export class FakeCallSessionRepository implements CallSessionRepository {
  rows = new Map<string, { call: CallSession; failed: number }>();
  events: { callId: number; event: CallEvent }[] = [];
  nextId = 1;
  /** Simulates another request modifying a call before save() runs. */
  conflictOnNextSave = false;
  /** Every save, as "call:<uuid>", in order. Share one array with the staff fake to check the lock order. */
  journal: string[] = [];
  /** Runs inside save() after the checks and before the write: lets a test interleave another request. */
  beforeWrite: ((call: CallSession) => void) | null = null;
  /** How to take back each write, newest last. The fake transaction runs these on rollback (see transaction.fake.ts). */
  undo: (() => void)[] = [];

  async findByUuid(_tx: Tx, uuid: CallUuid) {
    const row = this.rows.get(uuid.value);
    return row ? CallSession.restore(row.call.snapshot(), row.failed) : null;
  }

  /**
   * The AGENT side of findNextQueued's join: ids of active AVAILABLE agents. null (default) skips the check, so
   * tests that have no staff fake see every QUEUED call.
   */
  availableAgentIds: (() => number[]) | null = null;

  /**
   * The CUSTOMER side of the read-side LEFT JOIN (list, listByCustomer, findSummaryByUuid). null (default) means
   * no customer rows are attached. Point it at a FakeCustomerRepository when testing staff reads.
   */
  customerById: ((id: number) => CustomerSummary | null) | null = null;

  private toStaffSummary(call: CallSession): StaffCallSummary {
    const summary = toCallSessionSummary(call);
    const customer = summary.customerId === null ? null : (this.customerById?.(summary.customerId) ?? null);
    return { ...summary, customer };
  }

  /** Whether `agentId` REJECTED call `callId` after `since` (the CALL_EVENT side of the cooldown). */
  hasRejected(callId: number, agentId: number, since: Date): boolean {
    return this.events.some(
      ({ callId: id, event }) =>
        id === callId && event.type === "REJECTED" && "id" in event.actor && event.actor.id === agentId && event.occurredAt.getTime() > since.getTime(),
    );
  }

  async findNextQueued(_tx: Tx, { rejectedSince }: { rejectedSince: Date }) {
    const agents = this.availableAgentIds?.() ?? null;
    const queued = [...this.rows.values()].filter(
      ({ call }) => call.status === "QUEUED" && (agents === null || agents.some((agentId) => !this.hasRejected(call.id!, agentId, rejectedSince))),
    );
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

  async findQueuedSince(_tx: Tx, { emergency, standard }: { emergency: Date; standard: Date }) {
    const hits = [...this.rows.values()].filter(({ call }) => {
      if (call.status !== "QUEUED") return false;
      const cutoff = isPriorityReason(call.callReason) ? emergency : standard;
      return call.snapshot().queuedAt.getTime() < cutoff.getTime();
    });
    hits.sort((a, b) => {
      const diff = a.call.snapshot().queuedAt.getTime() - b.call.snapshot().queuedAt.getTime();
      return diff !== 0 ? diff : a.call.id! - b.call.id!;
    });
    return hits.map(({ call, failed }) => CallSession.restore(call.snapshot(), failed));
  }

  async findActiveCall(_tx: Tx, { customerId, deviceId }: { customerId: number | null; deviceId: string }): Promise<ActiveCallRef | null> {
    const active = [...this.rows.values()]
      .map(({ call }) => call)
      .filter((call) => isActive(call.status) && (call.deviceId === deviceId || (customerId !== null && call.customerId === customerId)));
    const exact = active.find((call) => call.deviceId === deviceId && call.customerId === customerId);
    const hit = exact ?? active[0];
    return hit ? { uuid: hit.uuid.value, callerType: hit.callerType, customerId: hit.customerId, deviceId: hit.deviceId } : null;
  }

  async findActiveByAgent(_tx: Tx, agentId: number) {
    const hit = [...this.rows.values()].find(({ call }) => call.agentId === agentId && (call.status === "RINGING" || call.status === "ONGOING"));
    return hit ? CallSession.restore(hit.call.snapshot(), hit.failed) : null;
  }

  async save(_tx: Tx, call: CallSession) {
    if (this.conflictOnNextSave) {
      this.conflictOnNextSave = false;
      throw conflict("changed");
    }
    this.journal.push(`call:${call.uuid.value}`);
    const loaded = call.loadedVersion;
    const stored = this.rows.get(call.uuid.value);
    if (loaded === null && stored) throw uniqueViolation(); // uq_call_session_call_uuid
    if (loaded) {
      const now = stored?.call;
      const heldSame = (now?.heldAt?.getTime() ?? null) === (loaded.heldAt?.getTime() ?? null);
      if (!now || now.status !== loaded.status || now.verificationStatus !== loaded.verificationStatus || now.agentId !== loaded.agentId || !heldSame) {
        throw conflict("changed");
      }
      // A first share that lost the race (the real UPDATE requires location_shared_at IS NULL).
      if (now.location && call.pendingEvents().some((e) => e.type === "LOCATION_SHARED")) throw conflict("changed");
    }

    // Only the changed columns reach the stored row; the rest keeps what other requests wrote meanwhile.
    const next = loaded && stored ? { ...stored.call.snapshot() } : { ...call.snapshot() };
    if (loaded) {
      const mine = call.snapshot();
      for (const column of call.changedColumns()) (next as Record<string, unknown>)[column] = mine[column];
    }
    this.assertActiveIndexes(call.uuid.value, next);
    this.beforeWrite?.(call);

    const id = call.id ?? this.nextId++;
    const written = call.pullEvents().map((event) => ({ callId: id, event }));
    this.events.push(...written);
    call.markSaved(id);
    next.id = id;
    this.undo.push(() => {
      if (stored) this.rows.set(call.uuid.value, stored);
      else this.rows.delete(call.uuid.value);
      this.events = this.events.filter((e) => !written.includes(e));
    });
    this.rows.set(call.uuid.value, { call: CallSession.restore(next, call.failedVerificationCount), failed: call.failedVerificationCount });
  }

  /** ux_call_active_customer / _agent / _device: one active call each. */
  private assertActiveIndexes(uuid: string, next: ReturnType<CallSession["snapshot"]>) {
    if (!isActive(next.status)) return;
    for (const { call } of this.rows.values()) {
      if (call.uuid.value === uuid || !isActive(call.status)) continue;
      const other = call.snapshot();
      if (other.deviceId === next.deviceId) throw uniqueViolation();
      if (next.customerId !== null && other.customerId === next.customerId) throw uniqueViolation();
      if (next.agentId !== null && other.agentId === next.agentId) throw uniqueViolation();
    }
  }

  async list({ status, page, pageSize }: ListCallSessionsParams) {
    const all = [...this.rows.values()]
      .filter(({ call }) => status === null || call.status === status)
      .sort((a, b) => b.call.snapshot().queuedAt.getTime() - a.call.snapshot().queuedAt.getTime() || b.call.id! - a.call.id!)
      .map(({ call }) => this.toStaffSummary(call));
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
      .map(({ call }) => this.toStaffSummary(call));
    return {
      items: all.slice((page - 1) * pageSize, page * pageSize),
      page,
      pageSize,
      total: all.length,
    };
  }

  async findSummaryByUuid(uuid: string) {
    const row = this.rows.get(uuid);
    return row ? this.toStaffSummary(row.call) : null;
  }

  async findLocation(callUuid: string) {
    return this.rows.get(callUuid)?.call.location ?? null;
  }

  async clearLocationsEndedBefore(_tx: Tx, cutoff: Date) {
    let cleared = 0;
    for (const [uuid, row] of this.rows) {
      const state = row.call.snapshot();
      if (state.locationSharedAt === null || state.endedAt === null || state.endedAt.getTime() >= cutoff.getTime()) continue;
      const empty = { locationLatitude: null, locationLongitude: null, locationAccuracy: null, locationCapturedAt: null, locationSharedAt: null };
      this.undo.push(() => this.rows.set(uuid, row));
      this.rows.set(uuid, { call: CallSession.restore({ ...state, ...empty }, row.failed), failed: row.failed });
      cleared++;
    }
    return cleared;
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

  async listQueuePositions() {
    const queued = [...this.rows.values()].filter(({ call }) => call.status === "QUEUED");
    queued.sort((a, b) => {
      const pa = isPriorityReason(a.call.callReason) ? 0 : 1;
      const pb = isPriorityReason(b.call.callReason) ? 0 : 1;
      return pa - pb || a.call.snapshot().queuedAt.getTime() - b.call.snapshot().queuedAt.getTime() || a.call.id! - b.call.id!;
    });
    return queued.map(({ call }, i) => ({ uuid: call.uuid.value, position: i + 1 }));
  }

  async listOngoingWithMedia() {
    return [...this.rows.values()]
      .filter(({ call }) => call.status === "ONGOING" && call.candidateType !== null)
      .map(({ call }) => ({ uuid: call.uuid.value, agentId: call.agentId! }));
  }

  async listHeldSince(cutoff: Date) {
    return [...this.rows.values()]
      .filter(({ call }) => call.status === "ONGOING" && call.heldAt !== null && call.heldAt.getTime() <= cutoff.getTime())
      .sort((a, b) => a.call.heldAt!.getTime() - b.call.heldAt!.getTime() || a.call.id! - b.call.id!)
      .map(({ call }) => ({ uuid: call.uuid.value, agentId: call.agentId!, heldAt: call.heldAt! }));
  }


  async findRecordingFlag(callUuid: string) {
    const id = this.rows.get(callUuid)?.call.id;
    const latest = this.events.filter((e) => e.callId === id && (e.event.type === "RECORDING_STARTED" || e.event.type === "RECORDING_STOPPED")).at(-1);
    return latest?.event.type === "RECORDING_STARTED" ? { active: true, startedAt: latest.event.occurredAt } : { active: false, startedAt: null };
  }

  /**
   * The RECORDING_CONSENT side of listUnarmedRecordings' join: GIVEN consents with their time. null (default) means
   * none. Point it at a FakeRecordingConsentRepository's rows.
   */
  givenConsents: (() => { callId: number; createdAt: Date }[]) | null = null;

  async listUnarmedRecordings({ consentBefore, limit }: { consentBefore: Date; limit: number }) {
    const consents = (this.givenConsents?.() ?? []).filter((c) => c.createdAt.getTime() <= consentBefore.getTime());
    consents.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.callId - b.callId);
    const uuids: string[] = [];
    for (const consent of consents) {
      const row = [...this.rows.values()].find(({ call }) => call.id === consent.callId);
      if (!row || row.call.status !== "ONGOING") continue;
      if (this.events.some((e) => e.callId === consent.callId && e.event.type === "RECORDING_STARTED")) continue;
      uuids.push(row.call.uuid.value);
    }
    return uuids.slice(0, limit);
  }

  async findUuidById(callId: number) {
    return [...this.rows.values()].find(({ call }) => call.id === callId)?.call.uuid.value ?? null;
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
