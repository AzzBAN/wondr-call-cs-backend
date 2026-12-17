import type { CallbackRow, DashboardRepository, DayStats, ListCallbacksParams, QueuedCall, QueueGroupStats, QueueStats, RosterRow, TicketStats } from "../../src/repositories/dashboard.repo";
import type { Page } from "../../src/shared/page";

const emptyGroup = (): QueueGroupStats => ({ count: 0, queuedEpochSecSum: 0, oldestQueuedAt: null });

/** A queue group from the instants its calls were queued (what the SQL SUM/MIN/COUNT would give). */
export function queueGroup(queuedAt: Date[]): QueueGroupStats {
  if (queuedAt.length === 0) return emptyGroup();
  return {
    count: queuedAt.length,
    queuedEpochSecSum: queuedAt.reduce((sum, at) => sum + at.getTime() / 1000, 0),
    oldestQueuedAt: new Date(Math.min(...queuedAt.map((at) => at.getTime()))),
  };
}

/** Canned answers for the dashboard queries; records what it was asked. */
export class FakeDashboardRepository implements DashboardRepository {
  queue: QueueStats = { emergency: emptyGroup(), standard: emptyGroup(), ongoing: 0, onHold: 0 };

  head: QueuedCall[] = [];
  day: DayStats = { total: 0, ended: 0, missed: 0, cancelled: 0, failed: 0, averageHandleSec: null, averageAnswerEmergencySec: null, averageAnswerStandardSec: null };
  agents: RosterRow[] = [];
  tickets: TicketStats = { open: 0, overdue: 0, unassigned: 0 };
  callbacks: Page<CallbackRow> = { items: [], page: 1, pageSize: 20, total: 0 };

  asked = { queueHeadLimit: [] as number[], dayRanges: [] as { from: Date; to: Date }[], ticketNow: [] as Date[], callbacks: [] as ListCallbacksParams[], snapshots: 0 };
  failWith: Error | null = null;

  private async answer<T>(value: T): Promise<T> {
    this.asked.snapshots++;
    await Promise.resolve();
    if (this.failWith) throw this.failWith;
    return value;
  }
  queueStats() {
    return this.answer(this.queue);
  }
  queueHead(limit: number) {
    this.asked.queueHeadLimit.push(limit);
    return this.answer(this.head);
  }
  dayStats(range: { from: Date; to: Date }) {
    this.asked.dayRanges.push(range);
    return this.answer(this.day);
  }
  roster() {
    return this.answer(this.agents);
  }
  ticketStats(now: Date) {
    this.asked.ticketNow.push(now);
    return this.answer(this.tickets);
  }
  listCallbacks(params: ListCallbacksParams) {
    this.asked.callbacks.push(params);
    return this.answer(this.callbacks);
  }
}
