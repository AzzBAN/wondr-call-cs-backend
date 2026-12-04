import type { RequestHandler } from "express";

/**
 * TEMPORARY: lets everything through. Exists only until the staff module provides `requireStaff`.
 * Then delete this and use `requireStaff` in routes/index.ts. createApp refuses production meanwhile.
 */
export const noAuthYet: RequestHandler = (_req, _res, next) => next();
