import type { CallReason } from "../../src/entities/call/call-session.entity";
import type { HandledCallGroup, HandledCallsParams, PerformanceRepository } from "../../src/repositories/performance.repo";

export type FakeHandledCall = { agentId: number; at: string; reason?: CallReason; ticket?: boolean; durationSec?: number | null };

/** Groups its calls into the asked slices, as the SQL does. */
export class FakePerformanceRepository implements PerformanceRepository {
  calls: FakeHandledCall[] = [];
  asked: HandledCallsParams[] = [];

  async handledCalls(params: HandledCallsParams): Promise<HandledCallGroup[]> {
    this.asked.push(params);
    const { edges, agentId } = params;
    const groups = new Map<string, HandledCallGroup>();
    for (const call of this.calls) {
      const at = new Date(call.at);
      if (agentId !== null && call.agentId !== agentId) continue;
      const slice = edges.findIndex((edge, i) => i < edges.length - 1 && at >= edge && at < edges[i + 1]!);
      if (slice < 0) continue;
      const callReason = call.reason ?? "GENERAL";
      const key = `${slice}|${call.agentId}|${callReason}`;
      const group = groups.get(key) ?? {
        slice, callReason, calls: 0, withTicket: 0, timedCalls: 0, durationSecSum: 0,
        agent: { id: call.agentId, fullName: `Agent ${call.agentId}`, employeeCode: `AGT-00000${call.agentId}` },
      };
      const durationSec = call.durationSec === undefined ? 60 : call.durationSec;
      group.calls++;
      if (call.ticket) group.withTicket++;
      if (durationSec !== null) {
        group.timedCalls++;
        group.durationSecSum += durationSec;
      }
      groups.set(key, group);
    }
    return [...groups.values()];
  }
}
