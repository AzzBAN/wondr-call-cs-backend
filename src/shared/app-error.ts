/**
 * Application-level error: thrown by use cases, controllers, policies and gateways when a request
 * cannot be served. Mapped to JSON by routes/error-handler.ts.
 * Business-rule violations inside an entity use DomainError instead.
 */
export const ERROR_STATUS = {
  BAD_REQUEST: 400,
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  GONE: 410,
  PAYLOAD_TOO_LARGE: 413,
  TOO_MANY_REQUESTS: 429,
  INTERNAL_ERROR: 500,
  UPSTREAM_ERROR: 502, // core banking or another external service failed
  SERVICE_UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export type AppErrorOptions = {
  /** Sent to the client as `error.details` (e.g. validation issues), so it must be safe to expose. */
  details?: unknown;
  /** The underlying error. Never in `error`; logged for 5xx and shown as `server_message` in development/staging. */
  cause?: unknown;
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, { details, cause }: AppErrorOptions = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AppError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.details = details;
  }
}

export const badRequest = (message: string, options?: AppErrorOptions) =>
  new AppError("BAD_REQUEST", message, options);
export const unauthorized = (message = "Authentication required", options?: AppErrorOptions) =>
  new AppError("UNAUTHORIZED", message, options);
export const forbidden = (message = "Not allowed", options?: AppErrorOptions) =>
  new AppError("FORBIDDEN", message, options);
export const notFound = (message = "Resource not found", options?: AppErrorOptions) =>
  new AppError("NOT_FOUND", message, options);
export const conflict = (message: string, options?: AppErrorOptions) => new AppError("CONFLICT", message, options);
export const tooManyRequests = (message = "Too many requests", options?: AppErrorOptions) =>
  new AppError("TOO_MANY_REQUESTS", message, options);
export const upstreamError = (message: string, options?: AppErrorOptions) =>
  new AppError("UPSTREAM_ERROR", message, options);
export const gone = (message: string, options?: AppErrorOptions) => new AppError("GONE", message, options);
