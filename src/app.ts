import cors from "cors";
import express, { type Express, type Router } from "express";
import type { Config } from "./config";
import { query } from "./database";
import { createErrorHandler, notFoundHandler } from "./routes/error-handler";
import { sendSuccess } from "./routes/response";
import { AppError } from "./shared/app-error";

export type AppOptions = {
  corsOrigins: string[];
  /** Refuses production (temporary unguarded routes); development and staging add `server_message` to errors. */
  nodeEnv: Config["nodeEnv"];
  /** The API routes: `routes` from routes/index.ts (src/index.ts), or a test router. */
  routes: Router;
};

/**
 * Builds the Express app. No listen() here, so tests can import it.
 * Order matters: cors → json → health → routes → 404 → error handler.
 */
export function createApp({ corsOrigins, nodeEnv, routes }: AppOptions): Express {
  if (nodeEnv === "production") {
    // Fail closed: customer, call and staff data must never be served without real auth.
    throw new Error(
      "Refusing to start in production: /api/customers, /api/calls and /api/staff use temporary auth (noAuthYet, dev policies).",
    );
  }
  const app = express();

  app.disable("x-powered-by");
  app.use(
    cors({
      origin: corsOrigins,
      methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
      credentials: true,
      optionsSuccessStatus: 204,
    }),
  );
  app.use(express.json({ limit: "100kb" }));

  // Health checks
  app.get("/health", (_req, res) => {
    sendSuccess(res, { status: "ok" });
  });
  app.get("/health/db", async (_req, res) => {
    try {
      const { rows } = await query<{ NOW: Date }>("SELECT SYSTIMESTAMP AS NOW FROM dual");
      sendSuccess(res, { status: "ok", dbTime: rows?.[0]?.NOW });
    } catch (err) {
      throw new AppError("SERVICE_UNAVAILABLE", "Database unavailable", { cause: err });
    }
  });

  app.use(routes);

  app.use(notFoundHandler);
  app.use(createErrorHandler({ exposeServerMessage: nodeEnv === "development" || nodeEnv === "staging" }));

  return app;
}
