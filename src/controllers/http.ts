import type { z } from "zod";
import type { StaffRole } from "../entities/staff/staff.entity";
import { AppError, forbidden, unauthorized } from "../shared/app-error";
import type { RecordingClaims } from "../shared/tokens";
import type { CallerIdentity, CustomerIdentity } from "../use-cases/call.use-cases";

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
  /** The staff member's role as the database has it now, set together with `staffId`. */
  staffRole: StaffRole | null;
  /** App user placing the call, set by a caller policy (policies/). null on routes without one. */
  caller: CallerIdentity | null;
  /** Playback token of a recording, set by `requireRecordingToken`. null on routes without one. */
  recording: RecordingClaims | null;
  /** Request headers, names in lower case (a repeated header is left out). */
  headers: Readonly<Record<string, string | undefined>>;
  /** Client address (`req.ip`; honours `config.trustProxyHops`, never a spoofed X-Forwarded-For otherwise). */
  ip: string;
};

/** What a controller returns. make-callback.ts wraps `body` in the standard success envelope. */
export type HttpResponse = { statusCode: number; body: unknown };

export type Controller = (req: HttpRequest) => Promise<HttpResponse>;

/** The bytes a binary route sends. routes/make-binary-callback.ts adds Range support. */
export type BinaryResponse = { bytes: Uint8Array; mimeType: string };
export type BinaryController = (req: HttpRequest) => Promise<BinaryResponse>;

/** One server-sent event. `data` is a single line (JSON); routes/make-stream-callback.ts writes it as `id:`/`event:`/`data:` lines. */
export type StreamFrame = { id: number; event: string; data: string };

/** Where a streaming controller puts events. The route layer wraps the open response around it. `send` and `comment` throw once the connection is gone. */
export type StreamSink = {
  send(frame: StreamFrame): void;
  /** A frame without data (`: text`), to keep an idle connection open. */
  comment(text: string): void;
  /** Bytes accepted but not yet written to the socket. */
  backlogBytes(): number;
  /** Ends the response. */
  end(): void;
};

/** A request for a response that stays open. `tokenExpiresAt` is when the token behind `staffId` stops being valid. */
export type StreamRequest = HttpRequest & { tokenExpiresAt: Date | null };

/** The stream's owner calls `close()` when the client is gone; it releases everything held for it. */
export type StreamHandle = { close(): void };

/**
 * A controller whose response never "returns": it opens a stream into `sink`, resolves with the handle once the
 * first event is out, and throws (before anything was written) to get a normal error response.
 */
export type StreamController = (req: StreamRequest, sink: StreamSink) => Promise<StreamHandle>;

export const ok = (body: unknown): HttpResponse => ({ statusCode: 200, body });
export const created = (body: unknown): HttpResponse => ({ statusCode: 201, body });

/** The staff id the policy put on the request. Fails closed (401) if the route has no staff policy. */
export function staffIdOf(req: HttpRequest): number {
  if (req.staffId === null) throw unauthorized("Staff login required");
  return req.staffId;
}

/** The role of the staff member the policy put on the request. Fails closed (401) if the route has no staff policy. */
export function staffRoleOf(req: HttpRequest): StaffRole {
  if (req.staffRole === null) throw unauthorized("Staff login required");
  return req.staffRole;
}

/** The logged-in wondr customer behind the request (403 for a guest or call token). Fails closed (401) without a caller policy. */
export function customerOf(req: HttpRequest): CustomerIdentity {
  const caller = callerOf(req);
  if (caller.type !== "AUTHENTICATED") throw forbidden("Only a logged-in customer can do this");
  return caller;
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
