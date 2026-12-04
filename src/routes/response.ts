import type { Response } from "express";

/**
 * Every JSON response has one of these two shapes:
 *   { "success": true,  "data": ..., "server_time": "2026-12-03T08:00:00.000Z" }
 *   { "success": false, "error": { "code": "NOT_FOUND", "message": "...", "details"?: ... },
 *     "server_time": "...", "server_message"?: "..." }
 *
 * `server_time` is the server clock (ISO-8601 UTC). `server_message` describes the internal error
 * (error chain, including ORA messages) and is only sent in development and staging.
 *
 * Success bodies are sent by make-callback.ts (from what a controller returns). Errors are never sent
 * directly: throw an AppError (or let a DomainError propagate) and error-handler.ts builds the error body.
 */
export type SuccessBody<T> = { success: true; data: T; server_time: string };
export type ApiError = { code: string; message: string; details?: unknown };
export type ErrorBody = { success: false; error: ApiError; server_time: string; server_message?: string };

export const serverTime = (): string => new Date().toISOString();

export function sendSuccess<T>(res: Response, data: T, status = 200): Response {
  return res.status(status).json({ success: true, data, server_time: serverTime() } satisfies SuccessBody<T>);
}
