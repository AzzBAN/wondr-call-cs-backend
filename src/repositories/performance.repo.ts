import type { CallReason } from "../entities/call/call-session.entity";
import type { Query } from "./types";

// Read-only query for the performance reports (team and "my performance"). One statement per report, so every
// number in it comes from the same moment.

export type HandledCallsParams = {
  /** Ascending instants, at least two. Slice `i` is [edges[i], edges[i + 1]). */
  edges: readonly Date[];
  /** Only this agent's calls; null = the whole team. */
  agentId: number | null;
};

/** The handled calls of one agent, for one reason, in one slice of time. */
export type HandledCallGroup = {
  /** Index into `edges`. */
  slice: number;
  agent: { id: number; fullName: string; employeeCode: string };
  callReason: CallReason;
  calls: number;
  /** Calls that have a ticket. A cancelled ticket does not count, as in the dashboard's callbacks list. */
  withTicket: number;
  /** Calls with a stored duration, and the sum of those durations. */
  timedCalls: number;
  durationSecSum: number;
};

export interface PerformanceRepository {
  /** ENDED calls grouped by slice, agent and reason; a call belongs to the slice it was answered in. */
  handledCalls(params: HandledCallsParams): Promise<HandledCallGroup[]>;
}

/**
 * ix_call_status is on (status, queued_at), but reports go by answered_at. A call waits minutes at most before it
 * is answered, so starting the index scan a day early misses nothing.
 */
const LONGEST_WAIT_MS = 86_400_000;

type Row = {
  SLICE: number;
  AGENT_ID: number;
  FULL_NAME: string;
  EMPLOYEE_CODE: string;
  CALL_REASON: string;
  CALLS: number;
  WITH_TICKET: number;
  TIMED_CALLS: number;
  DURATION_SUM: number | null;
};

export function makePerformanceRepository({ query }: { query: Query }): PerformanceRepository {
  const repository: PerformanceRepository = {
    async handledCalls({ edges, agentId }) {
      const last = edges.length - 1;
      const binds: Record<string, Date | number> = { scanFrom: new Date(edges[0]!.getTime() - LONGEST_WAIT_MS) };
      edges.forEach((edge, i) => (binds[`edge${i}`] = edge));
      if (agentId !== null) binds.agentId = agentId;

      // Only bind names are generated here, never values.
      const inner = edges.slice(1, last).map((_, i) => `WHEN cs.answered_at < :edge${i + 1} THEN ${i}`);
      const slice = inner.length === 0 ? "0" : `CASE ${inner.join(" ")} ELSE ${last - 1} END`;

      const { rows = [] } = await query<Row>(
        `SELECT g.slice, g.agent_id, u.full_name, a.employee_code, g.call_reason, g.calls, g.with_ticket, g.timed_calls, g.duration_sum
           FROM (SELECT slice, agent_id, call_reason,
                        COUNT(*) AS calls, SUM(has_ticket) AS with_ticket,
                        COUNT(duration_sec) AS timed_calls, SUM(duration_sec) AS duration_sum
                   FROM (SELECT ${slice} AS slice, cs.agent_id, cs.call_reason, cs.duration_sec,
                                CASE WHEN EXISTS (SELECT 1 FROM TICKET t WHERE t.call_id = cs.id AND t.status <> 'CANCELLED') THEN 1 ELSE 0 END AS has_ticket
                           FROM CALL_SESSION cs
                          WHERE cs.status = 'ENDED'
                            AND cs.queued_at >= :scanFrom AND cs.queued_at < :edge${last}
                            AND cs.answered_at >= :edge0 AND cs.answered_at < :edge${last}
                            ${agentId === null ? "" : "AND cs.agent_id = :agentId"})
                  GROUP BY slice, agent_id, call_reason) g
           JOIN STAFF_USER u ON u.id = g.agent_id
           JOIN AGENT a ON a.user_id = g.agent_id`,
        binds,
      );
      return rows.map((r) => ({
        slice: r.SLICE,
        agent: { id: r.AGENT_ID, fullName: r.FULL_NAME, employeeCode: r.EMPLOYEE_CODE },
        callReason: r.CALL_REASON as CallReason,
        calls: r.CALLS,
        withTicket: r.WITH_TICKET,
        timedCalls: r.TIMED_CALLS,
        durationSecSum: r.DURATION_SUM ?? 0,
      }));
    },
  };
  return Object.freeze(repository);
}
