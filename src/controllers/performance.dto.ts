import z from "zod";
import type { CallReason } from "../entities/call/call-session.entity";
import {
  REPORT_PERIODS,
  type CallCounts,
  type CallCountsFrom,
  type CallTotals,
  type PerformanceReport,
  type ReportPeriod,
  type TeamPerformanceReport,
} from "../use-cases/performance.use-cases";

// ---- Requests

export const PerformanceQuery = z.object({
  period: z.enum(REPORT_PERIODS).default("week"),
});
export type PerformanceQuery = z.infer<typeof PerformanceQuery>;

// ---- Responses

export type CallCountsFromResponse = CallCounts & { from: string };

export type PerformanceResponse = {
  period: ReportPeriod;
  from: string;
  to: string;
  totals: CallTotals;
  previous: CallTotals & { from: string; to: string };
  volume: CallCountsFromResponse[];
  trend: CallCountsFromResponse[];
  categories: (CallCounts & { callReason: CallReason })[];
};

export type TeamPerformanceResponse = PerformanceResponse & {
  agents: (CallTotals & { id: number; fullName: string; employeeCode: string; trend: CallCountsFromResponse[] })[];
};

const toCounts = (c: CallCounts): CallCounts => ({ calls: c.calls, resolved: c.resolved, withTicket: c.withTicket });
const toTotals = (t: CallTotals): CallTotals => ({ ...toCounts(t), averageHandleSec: t.averageHandleSec });
const toCountsFrom = (c: CallCountsFrom): CallCountsFromResponse => ({ from: c.from.toISOString(), ...toCounts(c) });

export function toPerformanceResponse(r: PerformanceReport): PerformanceResponse {
  return {
    period: r.period,
    from: r.from.toISOString(),
    to: r.to.toISOString(),
    totals: toTotals(r.totals),
    previous: { from: r.previous.from.toISOString(), to: r.previous.to.toISOString(), ...toTotals(r.previous) },
    volume: r.volume.map(toCountsFrom),
    trend: r.trend.map(toCountsFrom),
    categories: r.categories.map((c) => ({ callReason: c.callReason, ...toCounts(c) })),
  };
}

export function toTeamPerformanceResponse(r: TeamPerformanceReport): TeamPerformanceResponse {
  return {
    ...toPerformanceResponse(r),
    agents: r.agents.map((a) => ({
      id: a.id,
      fullName: a.fullName,
      employeeCode: a.employeeCode,
      ...toTotals(a),
      trend: a.trend.map(toCountsFrom),
    })),
  };
}
