import { toCallSessionSummary, type CallSession, type CallSessionSummary } from "../entities/call/call-session.entity";
import { toStaffSummary, type Staff } from "../entities/staff/staff.entity";
import type { CallSessionRepository } from "../repositories/call-sessions.repo";
import type { StaffRepository } from "../repositories/staff.repo";
import type { Transaction, Tx } from "../repositories/types";
import { AppError } from "../shared/app-error";
import { logger } from "../shared/logger";
import type { AppEvent, AppEventBus } from "./app-events";

/**
 * What a use case collects while its transaction runs. Nothing leaves the process until the transaction
 * committed: if it throws, the events and the dispatch request are dropped with it.
 */
export type Unit = {
  /** Announce after commit, in the order given. */
  publish(event: AppEvent): void;
  /** Try to dispatch after commit: a call is waiting in the queue, or an agent became AVAILABLE. */
  requestDispatch(): void;
};

export type UnitOfWork = {
  /** Runs `fn` in one transaction; on commit publishes what it collected, then dispatches if it asked to. */
  run<T>(fn: (tx: Tx, unit: Unit) => Promise<T>): Promise<T>;
};

export function makeUnitOfWork({
  transaction,
  bus,
  dispatch,
}: {
  transaction: Transaction;
  bus: AppEventBus;
  /** Best effort: a failing dispatch is logged and never fails the request that asked for it. */
  dispatch: (() => Promise<unknown>) | undefined;
}): UnitOfWork {
  return {
    async run(fn) {
      const events: AppEvent[] = [];
      let dispatchRequested = false;
      const unit: Unit = {
        publish: (event) => void events.push(event),
        requestDispatch: () => void (dispatchRequested = true),
      };
      const result = await transaction((tx) => fn(tx, unit));
      for (const event of events) bus.publish(event);
      if (dispatchRequested && dispatch) {
        try {
          await dispatch();
        } catch (err) {
          logger.error("Dispatch after a change failed", err);
        }
      }
      return result;
    },
  };
}

/**
 * Saves a call and announces it: one CALL_CHANGED per CALL_EVENT written (in order, each carrying the call as
 * saved). A call that is waiting in the queue asks for a dispatch. Returns the saved summary.
 */
export async function saveCall(tx: Tx, unit: Unit, repository: Pick<CallSessionRepository, "save">, call: CallSession): Promise<CallSessionSummary> {
  const causes = call.pendingEvents().map((event) => event.type);
  await repository.save(tx, call);
  const summary = toCallSessionSummary(call);
  for (const cause of causes) unit.publish({ type: "CALL_CHANGED", cause, call: summary });
  if (causes.length > 0 && call.status === "QUEUED") unit.requestDispatch();
  return summary;
}

/**
 * Saves a staff account and announces an availability change (AGENT_CHANGED). A new account is not a change.
 * An agent that just became AVAILABLE asks for a dispatch.
 */
export async function saveStaff(tx: Tx, unit: Unit, repository: Pick<StaffRepository, "save">, staff: Staff): Promise<void> {
  const isNew = staff.id === null;
  const before = staff.availabilityWhenLoaded;
  await repository.save(tx, staff);
  if (isNew || staff.availability === before) return;
  unit.publish({ type: "AGENT_CHANGED", staff: toStaffSummary(staff) });
  if (staff.availability === "AVAILABLE") unit.requestDispatch();
}

/** Oracle ORA-00001: a unique index said no (a second active call, a reused call id, a second consent). */
export function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  return ("code" in err && err.code === "ORA-00001") || ("errorNum" in err && err.errorNum === 1);
}

/** Someone else changed the row first (our conditional UPDATE found nothing), or a unique index refused. Safe to skip or retry. */
export function isConflictError(err: unknown): boolean {
  return (err instanceof AppError && err.code === "CONFLICT") || isUniqueViolation(err);
}
