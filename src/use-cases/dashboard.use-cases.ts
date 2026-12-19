import type { CallerType, CallReason } from "../entities/call/call-session.entity";
import { AGENT_AVAILABILITIES, type AgentAvailability } from "../entities/staff/staff.entity";
import type { CallbackRow, DashboardRepository } from "../repositories/dashboard.repo";
import { badRequest } from "../shared/app-error";
import { isCalendarDay, jakartaDayOf, jakartaDayRange } from "../shared/jakarta-day";
import type { Page } from "../shared/page";
import type { AppEventBus } from "./app-events";
import { makeDashboardStream, realTimers, type DashboardStream, type StreamHandle, type StreamLimits, type StreamTimers, type StreamViewer } from "./dashboard-stream";
import type { StaffUseCases } from "./staff.use-cases";

// =============================================================================
// Types
// =============================================================================

export type QueuePriority = "EMERGENCY" | "STANDARD";

export type QueueCallSummary = {
  uuid: string;
  /** 1-based, in dispatch order. */
  position: number;
  callReason: CallReason;
  priority: QueuePriority;
  callerType: CallerType;
  waitSec: number;
  status: "QUEUED";
};

export type AgentRosterEntry = {
  id: number;
  fullName: string;
  employeeCode: string;
  availability: AgentAvailability;
  statusChangedAt: Date;
  currentCallUuid: string | null;
  onHoldSince: Date | null;
};

/** What the supervisor wallboard shows. Seconds are rounded to one decimal; a day is the Asia/Jakarta calendar day. */
export type DashboardSnapshot = {
  queue: {
    emergency: number;
    standard: number;
    averageWaitSec: number;
    longestWaitSec: number;
    /** An emergency call has waited more than 30 s (PRD §1.3). */
    emergencySlaBreached: boolean;
    /** The first 50 waiting calls. */
    calls: QueueCallSummary[];
  };
  /** ONGOING calls (includes held calls). */
  activeCalls: number;
  /** ONGOING calls currently on hold. */
  onHold: number;
  today: {
    total: number;
    ended: number;
    missed: number;
    cancelled: number;
    failed: number;
    /** (missed + cancelled) / total, in percent; 0 on a day without calls. */
    abandonedRatePct: number;
    /** null while nothing was handled yet. */
    averageHandleSec: number | null;
    /** Queued → answered; null while no such call was answered. */
    averageAnswerSec: { emergency: number | null; standard: number | null };
  };
  agents: { counts: Record<AgentAvailability, number>; roster: AgentRosterEntry[] };
  /** Tickets that are not closed. */
  tickets: { open: number; overdue: number; unassigned: number };
  generatedAt: Date;
};

export type ListCallbacksInput = {
  /** `YYYY-MM-DD`, an Asia/Jakarta day; null = today. */
  date: string | null;
  /** true: only calls that have a ticket; false: only those without. */
  handled: boolean | null;
  page: number;
  pageSize: number;
};

export type OpenStreamInput = StreamViewer;

export interface DashboardUseCases {
  /** GET /api/dashboard/snapshot: the wallboard numbers once. */
  getSnapshot(): Promise<DashboardSnapshot>;
  /** GET /api/dashboard/callbacks: MISSED and FAILED calls of a Jakarta day, newest first, each with the ticket that handled it. */
  listCallbacks(input: ListCallbacksInput): Promise<Page<CallbackRow>>;
  /**
   * GET /api/dashboard/stream: the viewer's sink gets a snapshot now, a new one after changes (at most one a
   * second) and every 5 s while calls wait, and an alert for a failed verification or a fraud report. The hub ends
   * the stream when the token expires or the account loses access. Rejects when the first snapshot fails.
   */
  openStream(input: OpenStreamInput): Promise<StreamHandle>;
  /** Shutdown: ends every open stream and stops the hub's timers. */
  close(): void;
}

export type DashboardUseCaseDeps = {
  dashboardRepository: DashboardRepository;
  bus: Pick<AppEventBus, "subscribe">;
  /** From the staff use cases: re-checks that a viewer is still active and still SUPERVISOR or ADMIN. */
  getStaff: StaffUseCases["getStaff"];
  clock: () => Date;
  timers?: StreamTimers;
  /** Overrides the stream's intervals and limits (tests). */
  streamLimits?: Partial<StreamLimits>;
};

/** PRD §1.3: emergency calls must be answered in under 30 seconds. */
const EMERGENCY_SLA_SEC = 30;
const QUEUE_LIST_LIMIT = 50;

const isEmergency = (reason: CallReason) => reason === "BLOCK_CARD" || reason === "FRAUD_REPORT";
const oneDecimal = (n: number) => Math.round(n * 10) / 10;
const oneDecimalOrNull = (n: number | null) => (n === null ? null : oneDecimal(n));

export function makeDashboardUseCases({ dashboardRepository: repo, bus, getStaff, clock, timers = realTimers, streamLimits }: DashboardUseCaseDeps): DashboardUseCases {
  async function computeSnapshot(): Promise<DashboardSnapshot> {
    const now = clock();
    const today = jakartaDayRange(jakartaDayOf(now));
    const [queue, head, day, roster, tickets] = await Promise.all([
      repo.queueStats(),
      repo.queueHead(QUEUE_LIST_LIMIT),
      repo.dayStats(today),
      repo.roster(),
      repo.ticketStats(now),
    ]);

    const waitingNow = queue.emergency.count + queue.standard.count;
    const nowSec = now.getTime() / 1000;
    const averageWaitSec = waitingNow === 0 ? 0 : (waitingNow * nowSec - queue.emergency.queuedEpochSecSum - queue.standard.queuedEpochSecSum) / waitingNow;
    const waitOf = (queuedAt: Date | null) => (queuedAt === null ? 0 : Math.max(0, (now.getTime() - queuedAt.getTime()) / 1000));
    const longestEmergencyWaitSec = waitOf(queue.emergency.oldestQueuedAt);

    const counts = Object.fromEntries(AGENT_AVAILABILITIES.map((a) => [a, 0])) as Record<AgentAvailability, number>;
    for (const agent of roster) counts[agent.availability]++;

    return {
      queue: {
        emergency: queue.emergency.count,
        standard: queue.standard.count,
        averageWaitSec: oneDecimal(Math.max(0, averageWaitSec)),
        longestWaitSec: oneDecimal(Math.max(waitOf(queue.emergency.oldestQueuedAt), waitOf(queue.standard.oldestQueuedAt))),
        emergencySlaBreached: longestEmergencyWaitSec > EMERGENCY_SLA_SEC,
        calls: head.map((call) => ({
          uuid: call.uuid,
          position: call.position,
          callReason: call.callReason,
          priority: isEmergency(call.callReason) ? "EMERGENCY" : "STANDARD",
          callerType: call.callerType,
          waitSec: Math.floor(waitOf(call.queuedAt)),
          status: "QUEUED",
        })),
      },
      activeCalls: queue.ongoing,
      onHold: queue.onHold,
      today: {

        total: day.total,
        ended: day.ended,
        missed: day.missed,
        cancelled: day.cancelled,
        failed: day.failed,
        abandonedRatePct: day.total === 0 ? 0 : oneDecimal(((day.missed + day.cancelled) / day.total) * 100),
        averageHandleSec: oneDecimalOrNull(day.averageHandleSec),
        averageAnswerSec: {
          emergency: oneDecimalOrNull(day.averageAnswerEmergencySec),
          standard: oneDecimalOrNull(day.averageAnswerStandardSec),
        },
      },
      agents: { counts, roster },
      tickets,
      generatedAt: now,
    };
  }

  const hub: DashboardStream = makeDashboardStream({ computeSnapshot, bus, getStaff, clock, timers, limits: streamLimits });

  const useCases: DashboardUseCases = {
    getSnapshot: computeSnapshot,

    async listCallbacks({ date, handled, page, pageSize }) {
      if (date !== null && !isCalendarDay(date)) throw badRequest("date must be a real calendar day written YYYY-MM-DD");
      const { from, to } = jakartaDayRange(date ?? jakartaDayOf(clock()));
      return repo.listCallbacks({ from, to, handled, page, pageSize });
    },

    openStream: (viewer) => hub.open(viewer),

    close: () => hub.close(),
  };
  return Object.freeze(useCases);
}
