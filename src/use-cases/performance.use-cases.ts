import type { CallReason } from "../entities/call/call-session.entity";
import type { HandledCallGroup, PerformanceRepository } from "../repositories/performance.repo";
import { jakartaPeriodStart, type CalendarUnit } from "../shared/jakarta-day";

// =============================================================================
// Types
// =============================================================================

export const REPORT_PERIODS = ["today", "week", "month"] as const;
export type ReportPeriod = (typeof REPORT_PERIODS)[number];

/** Handled calls: `resolved` on the call itself, or `withTicket` (a ticket that was not cancelled). They add up to `calls`. */
export type CallCounts = { calls: number; resolved: number; withTicket: number };
/** `averageHandleSec` has one decimal; null without calls. */
export type CallTotals = CallCounts & { averageHandleSec: number | null };
export type CallCountsFrom = CallCounts & { from: Date };

export type PerformanceReport = {
  period: ReportPeriod;
  /** Start of the Jakarta day, week (Monday) or month. */
  from: Date;
  /** When the report was made. */
  to: Date;
  totals: CallTotals;
  /** The same elapsed span of the period before, so a half-finished week compares fairly. */
  previous: CallTotals & { from: Date; to: Date };
  /** This period up to now, empty buckets included: per hour (today), day (week) or 7 days from the 1st (month). */
  volume: CallCountsFrom[];
  /** The last four periods, oldest first; the last one is this period so far. */
  trend: CallCountsFrom[];
  /** Highest ticket share first. Reasons without calls are left out. */
  categories: (CallCounts & { callReason: CallReason })[];
};

export type AgentPerformance = CallTotals & {
  id: number;
  fullName: string;
  employeeCode: string;
  /** The same four periods as the report's `trend`. */
  trend: CallCountsFrom[];
};

/** `agents`: everyone who handled a call this period, highest resolved share first. */
export type TeamPerformanceReport = PerformanceReport & { agents: AgentPerformance[] };

export interface PerformanceUseCases {
  /** GET /api/dashboard/performance: all agents together, plus one row per agent. */
  getTeamPerformance(input: { period: ReportPeriod }): Promise<TeamPerformanceReport>;
  /** GET /api/staff/me/performance: the signed-in agent's own calls. */
  getMyPerformance(input: { agentId: number; period: ReportPeriod }): Promise<PerformanceReport>;
}

export type PerformanceUseCaseDeps = {
  performanceRepository: PerformanceRepository;
  clock: () => Date;
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Jakarta has no daylight saving time, so every bucket of a period has the same length. */
const PERIODS: Record<ReportPeriod, { unit: CalendarUnit; bucketMs: number }> = {
  today: { unit: "day", bucketMs: HOUR_MS },
  week: { unit: "week", bucketMs: DAY_MS },
  month: { unit: "month", bucketMs: 7 * DAY_MS },
};
/** Periods on the trend, the current one included. */
const TREND_PERIODS = 4;

type Range = { from: Date; to: Date };
type DatedGroup = HandledCallGroup & Range;

function totalsOf(groups: readonly DatedGroup[]): CallTotals {
  const sum = (pick: (g: DatedGroup) => number) => groups.reduce((total, g) => total + pick(g), 0);
  const calls = sum((g) => g.calls);
  const withTicket = sum((g) => g.withTicket);
  const timedCalls = sum((g) => g.timedCalls);
  const averageHandleSec = timedCalls === 0 ? null : Math.round((sum((g) => g.durationSecSum) / timedCalls) * 10) / 10;
  return { calls, resolved: calls - withTicket, withTicket, averageHandleSec };
}

function countsOf(groups: readonly DatedGroup[]): CallCounts {
  const { calls, resolved, withTicket } = totalsOf(groups);
  return { calls, resolved, withTicket };
}

const within = (groups: readonly DatedGroup[], { from, to }: Range) => groups.filter((g) => g.from >= from && g.to <= to);
const countsPerRange = (groups: readonly DatedGroup[], ranges: readonly Range[]): CallCountsFrom[] =>
  ranges.map((range) => ({ from: range.from, ...countsOf(within(groups, range)) }));

function groupBy<K>(groups: readonly DatedGroup[], keyOf: (g: DatedGroup) => K): Map<K, DatedGroup[]> {
  const byKey = new Map<K, DatedGroup[]>();
  for (const group of groups) {
    const list = byKey.get(keyOf(group));
    if (list) list.push(group);
    else byKey.set(keyOf(group), [group]);
  }
  return byKey;
}

const ticketShare = (c: CallCounts) => c.withTicket / c.calls;

/** The spans of time a report is about. */
function rangesOf(period: ReportPeriod, now: Date) {
  const { unit, bucketMs } = PERIODS[period];
  const starts = Array.from({ length: TREND_PERIODS }, (_, i) => jakartaPeriodStart(unit, now, TREND_PERIODS - 1 - i));
  const trend = starts.map((from, i): Range => ({ from, to: starts[i + 1] ?? now }));
  const current = trend[TREND_PERIODS - 1]!;
  const before = trend[TREND_PERIODS - 2]!;
  // The month before can be shorter than the time elapsed in this one.
  const elapsedMs = now.getTime() - current.from.getTime();
  const previous: Range = { from: before.from, to: new Date(Math.min(before.to.getTime(), before.from.getTime() + elapsedMs)) };
  const bucketCount = Math.max(1, Math.ceil(elapsedMs / bucketMs));
  const volume = Array.from({ length: bucketCount }, (_, i): Range => {
    const from = current.from.getTime() + i * bucketMs;
    return { from: new Date(from), to: new Date(Math.min(from + bucketMs, now.getTime())) };
  });
  return { current, previous, trend, volume };
}

export function makePerformanceUseCases({ performanceRepository, clock }: PerformanceUseCaseDeps): PerformanceUseCases {
  async function load(period: ReportPeriod, agentId: number | null) {
    const now = clock();
    const ranges = rangesOf(period, now);
    // Cut time at every boundary the report needs, so each range is a whole number of slices.
    const instants = [...ranges.trend, ranges.previous, ...ranges.volume].flatMap((r) => [r.from.getTime(), r.to.getTime()]);
    const edges = [...new Set(instants)].sort((a, b) => a - b).map((ms) => new Date(ms));
    const groups = (await performanceRepository.handledCalls({ edges, agentId })).map(
      (g): DatedGroup => ({ ...g, from: edges[g.slice]!, to: edges[g.slice + 1]! }),
    );
    const current = within(groups, ranges.current);

    const report: PerformanceReport = {
      period,
      from: ranges.current.from,
      to: now,
      totals: totalsOf(current),
      previous: { ...ranges.previous, ...totalsOf(within(groups, ranges.previous)) },
      volume: countsPerRange(groups, ranges.volume),
      trend: countsPerRange(groups, ranges.trend),
      categories: [...groupBy(current, (g) => g.callReason)]
        .map(([callReason, own]) => ({ callReason, ...countsOf(own) }))
        .sort((a, b) => ticketShare(b) - ticketShare(a) || b.calls - a.calls),
    };
    return { report, groups, ranges };
  }

  const useCases: PerformanceUseCases = {
    async getTeamPerformance({ period }) {
      const { report, groups, ranges } = await load(period, null);
      const agents = [...groupBy(groups, (g) => g.agent.id).values()]
        .map((own): AgentPerformance => ({ ...own[0]!.agent, ...totalsOf(within(own, ranges.current)), trend: countsPerRange(own, ranges.trend) }))
        .filter((agent) => agent.calls > 0)
        .sort((a, b) => ticketShare(a) - ticketShare(b) || b.calls - a.calls || a.id - b.id);
      return { ...report, agents };
    },

    async getMyPerformance({ agentId, period }) {
      return (await load(period, agentId)).report;
    },
  };
  return Object.freeze(useCases);
}
