import type { RequestHandler } from "express";
import type { Controller, HttpRequest } from "../controllers/http";
import { sendSuccess } from "./response";

/**
 * The only bridge between Express and controllers:
 *  1. turns `req` into a plain HttpRequest (with the identity a policy set),
 *  2. calls the controller,
 *  3. sends its result in the standard success envelope, or passes any error to error-handler.ts.
 */
export function makeCallback(controller: Controller): RequestHandler {
  return async (req, res, next) => {
    const httpRequest: HttpRequest = {
      method: req.method,
      path: req.path,
      params: req.params,
      query: req.query,
      body: req.body,
      staffId: req.staffId ?? null,
      caller: req.caller ?? null,
    };
    try {
      const { statusCode, body } = await controller(httpRequest);
      sendSuccess(res, body, statusCode);
    } catch (err) {
      next(err);
    }
  };
}
