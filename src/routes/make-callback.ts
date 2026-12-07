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
      sendSuccess(res, body, statusCode);
    } catch (err) {
      next(err);
    }
  };
}
