import type { z } from "zod";
import { AppError, unauthorized } from "../shared/app-error";
import type { CallerIdentity } from "../use-cases/call.use-cases";

/**
 * What a controller sees of a request: plain data, no Express. routes/make-callback.ts builds it from
 * `req`, so controllers can be called (and tested) without a server.
 */
export type HttpRequest = {
  method: string;
  path: string;
  params: unknown;
  query: unknown;
  body: unknown;
  /** STAFF_USER id, set by a staff policy (policies/). null on routes without one. */
  staffId: number | null;
  /** App user placing the call, set by a caller policy (policies/). null on routes without one. */
  caller: CallerIdentity | null;
};

/** What a controller returns. make-callback.ts wraps `body` in the standard success envelope. */
export type HttpResponse = { statusCode: number; body: unknown };

export type Controller = (req: HttpRequest) => Promise<HttpResponse>;

export const ok = (body: unknown): HttpResponse => ({ statusCode: 200, body });
export const created = (body: unknown): HttpResponse => ({ statusCode: 201, body });

/** The staff id the policy put on the request. Fails closed (401) if the route has no staff policy. */
export function staffIdOf(req: HttpRequest): number {
  if (req.staffId === null) throw unauthorized("Staff login required");
  return req.staffId;
}

/** The caller the policy put on the request. Fails closed (401) if the route has no caller policy. */
export function callerOf(req: HttpRequest): CallerIdentity {
  if (req.caller === null) throw unauthorized("Caller token required");
  return req.caller;
}

type Schemas = { params?: z.ZodType; query?: z.ZodType; body?: z.ZodType };
type Validated<S extends Schemas> = { [K in keyof S]: S[K] extends z.ZodType ? z.output<S[K]> : never };

/**
 * Validates request parts against DTO schemas (controllers/<area>.dto.ts) and returns the parsed values:
 * coerced, trimmed, defaults applied, unknown keys stripped. Every issue of every part is reported in one
 * 400 VALIDATION_ERROR whose `details` are `{ in, path, message }`.
 *
 *   const { params, body } = validateRequest(req, { params: CallUuidParams, body: EndCallBody });
 */
export function validateRequest<S extends Schemas>(req: HttpRequest, schemas: S): Validated<S> {
  const issues: { in: string; path: string; message: string }[] = [];
  const parsed: Partial<Record<keyof Schemas, unknown>> = {};

  for (const part of ["params", "query", "body"] as const) {
    const schema = schemas[part];
    if (!schema) continue;

    const result = schema.safeParse(req[part] ?? {});
    if (result.success) {
      parsed[part] = result.data;
      continue;
    }
    for (const i of result.error.issues) {
      issues.push({ in: part, path: i.path.join("."), message: i.message });
    }
  }

  if (issues.length > 0) {
    throw new AppError("VALIDATION_ERROR", "Request validation failed", { details: issues });
  }
  // Every key of S was parsed by its own schema above, so each value has that schema's output type.
  const validated = parsed as Validated<S>;
  return validated;
}
