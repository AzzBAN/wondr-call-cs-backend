import z from "zod";
import type { CallReason, CallerType } from "../entities/call/call-session.entity";
import type { AgentAvailability } from "../entities/staff/staff.entity";
import type { CallbackRow } from "../repositories/dashboard.repo";
import { isCalendarDay } from "../shared/jakarta-day";
import type { DashboardAlert } from "../use-cases/dashboard-stream";
import type { DashboardSnapshot, QueuePriority } from "../use-cases/dashboard.use-cases";

// ---- Requests

/** `date` is an Asia/Jakarta calendar day. `handled=true|false` keeps calls with / without a ticket. */
export const ListCallbacksQuery = z.object({
  date: z
    .string()
    .trim()
    .refine(isCalendarDay, "must be a real calendar day written YYYY-MM-DD")
    .optional(),
  handled: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListCallbacksQuery = z.infer<typeof ListCallbacksQuery>;

// ---- Responses

export type DashboardSnapshotResponse = {
  queue: {
    emergency: number;
    standard: number;
    averageWaitSec: number;
    longestWaitSec: number;
    emergencySlaBreached: boolean;
    calls: {
      uuid: string;
      position: number;
      callReason: CallReason;
      priority: QueuePriority;
      callerType: CallerType;
      waitSec: number;
      status: "QUEUED";
    }[];
  };
  activeCalls: number;
  onHold: number;
  today: {
    total: number;
    ended: number;
    missed: number;
    cancelled: number;
    failed: number;
    abandonedRatePct: number;
    averageHandleSec: number | null;
    averageAnswerSec: { emergency: number | null; standard: number | null };
  };
  agents: {
    counts: Record<AgentAvailability, number>;
    roster: {
      id: number;
      fullName: string;
      employeeCode: string;
      availability: AgentAvailability;
      statusChangedAt: string;
      currentCallUuid: string | null;
      onHoldSince: string | null;
    }[];
  };
  tickets: { open: number; overdue: number; unassigned: number };
  generatedAt: string;
};

export function toDashboardSnapshotResponse(s: DashboardSnapshot): DashboardSnapshotResponse {
  return {
    queue: {
      emergency: s.queue.emergency,
      standard: s.queue.standard,
      averageWaitSec: s.queue.averageWaitSec,
      longestWaitSec: s.queue.longestWaitSec,
      emergencySlaBreached: s.queue.emergencySlaBreached,
      calls: s.queue.calls.map((c) => ({
        uuid: c.uuid,
        position: c.position,
        callReason: c.callReason,
        priority: c.priority,
        callerType: c.callerType,
        waitSec: c.waitSec,
        status: c.status,
      })),
    },
    activeCalls: s.activeCalls,
    onHold: s.onHold,
    today: {
      total: s.today.total,
      ended: s.today.ended,
      missed: s.today.missed,
      cancelled: s.today.cancelled,
      failed: s.today.failed,
      abandonedRatePct: s.today.abandonedRatePct,
      averageHandleSec: s.today.averageHandleSec,
      averageAnswerSec: { emergency: s.today.averageAnswerSec.emergency, standard: s.today.averageAnswerSec.standard },
    },
    agents: {
      counts: { ...s.agents.counts },
      roster: s.agents.roster.map((a) => ({
        id: a.id,
        fullName: a.fullName,
        employeeCode: a.employeeCode,
        availability: a.availability,
        statusChangedAt: a.statusChangedAt.toISOString(),
        currentCallUuid: a.currentCallUuid,
        onHoldSince: a.onHoldSince ? a.onHoldSince.toISOString() : null,
      })),
    },
    tickets: { open: s.tickets.open, overdue: s.tickets.overdue, unassigned: s.tickets.unassigned },
    generatedAt: s.generatedAt.toISOString(),
  };
}

export type DashboardAlertResponse = { kind: DashboardAlert["kind"]; callUuid: string; agentId: number | null; at: string };

export function toDashboardAlertResponse(a: DashboardAlert): DashboardAlertResponse {
  return { kind: a.kind, callUuid: a.callUuid, agentId: a.agentId, at: a.at.toISOString() };
}

export type CallbackResponse = Omit<CallbackRow, "endedAt"> & { endedAt: string };

export function toCallbackResponse(c: CallbackRow): CallbackResponse {
  return {
    uuid: c.uuid,
    status: c.status,
    callReason: c.callReason,
    callerName: c.callerName,
    callbackPhone: c.callbackPhone,
    cif: c.cif,
    endedAt: c.endedAt.toISOString(),
    ticketNumber: c.ticketNumber,
  };
}
