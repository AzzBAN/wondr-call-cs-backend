import type { ErrorRequestHandler, RequestHandler } from "express";
import { DomainError } from "../entities/domain-error";
import { AppError, badRequest, conflict, notFound } from "../shared/app-error";
import { logger } from "../shared/logger";
import { serverTime, type ApiError, type ErrorBody } from "./response";

/** Unmatched routes → 404. Mount after all routers. */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(notFound(`Route ${req.method} ${req.path} not found`));
};

export type ErrorHandlerOptions = {
  /** Adds `server_message` (the internal error chain) to error bodies. Development and staging only. */
  exposeServerMessage: boolean;
};

/**
 * The only place that sends error bodies. Mount last.
 * The client gets a safe `error`; the original error (stack, ORA message, cause) is logged for 5xx
 * and only shown as `server_message` when `exposeServerMessage` is on.
 */
export function createErrorHandler({ exposeServerMessage }: ErrorHandlerOptions): ErrorRequestHandler {
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);

    const { status, code, message, details } = toHttpError(err);
    if (status >= 500) logger.error(`${req.method} ${req.path} → ${status}`, err);

    const body: ErrorBody = { success: false, error: { code, message, details }, server_time: serverTime() };
    if (exposeServerMessage) body.server_message = describe(err);
    res.status(status).json(body);
  };
}

type HttpError = ApiError & { status: number };

/** Maps anything thrown to a status and a client-safe error. Unknown errors become a generic 500. */
function toHttpError(err: unknown): HttpError {
  if (err instanceof AppError) return err;
  if (err instanceof DomainError) return { status: 409, code: err.code, message: err.message };
  // Unique index violation, e.g. "1 active call per customer/device/agent" (spec rule #1).
  if (isOracleUniqueViolation(err)) return conflict("Resource already exists or is still active");

  // express.json() failures.
  const type = (err as { type?: unknown } | null)?.type;
  if (type === "entity.parse.failed") return badRequest("Malformed JSON body");
  if (type === "entity.too.large") return new AppError("PAYLOAD_TOO_LARGE", "Request body too large");

  return new AppError("INTERNAL_ERROR", "Internal server error");
}

function isOracleUniqueViolation(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; errorNum?: unknown };
  return e.code === "ORA-00001" || e.errorNum === 1;
}

/** "AppError: Core banking is unavailable ← TimeoutError: The operation timed out" */
function describe(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  while (current !== undefined && parts.length < 5) {
    if (!(current instanceof Error)) {
      parts.push(String(current));
      break;
    }
    parts.push(`${current.name}: ${current.message}`);
    current = current.cause;
  }
  return parts.join(" ← ");
}
