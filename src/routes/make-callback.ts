import type { Request, RequestHandler } from "express";
import type { Controller, HttpRequest } from "../controllers/http";
import { sendSuccess } from "./response";

/** `req` as a plain HttpRequest, with the identity a policy set. Shared with make-stream-callback.ts. */
export function toHttpRequest(req: Request): HttpRequest {
  return {
    method: req.method,
    path: req.path,
    params: req.params,
    query: req.query,
    body: req.body,
    staffId: req.staffId ?? null,
    staffRole: req.staffRole ?? null,
    caller: req.caller ?? null,
    recording: req.recording ?? null,
    headers: Object.fromEntries(Object.entries(req.headers).filter((e): e is [string, string] => typeof e[1] === "string")),
    ip: req.ip ?? "unknown",
  };
}

/**
 * The only bridge between Express and controllers:
 *  1. turns `req` into a plain HttpRequest (with the identity a policy set),
 *  2. calls the controller,
 *  3. sends its result in the standard success envelope, or passes any error to error-handler.ts.
 */
export function makeCallback(controller: Controller): RequestHandler {
  return async (req, res, next) => {
    try {
      const { statusCode, body } = await controller(toHttpRequest(req));
      if (statusCode === 204) res.status(204).end(); // no body, so no envelope
      else sendSuccess(res, body, statusCode);
    } catch (err) {
      next(err);
    }
  };
}
