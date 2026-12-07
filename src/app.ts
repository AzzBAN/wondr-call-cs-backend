import cors from "cors";
import express, { type Express, type Router } from "express";
import type { Config } from "./config";
import { query } from "./database";
import { makeDocsRoutes } from "./routes/docs.routes";
import { createErrorHandler, notFoundHandler } from "./routes/error-handler";
import { sendSuccess } from "./routes/response";
import { AppError } from "./shared/app-error";

export type AppOptions = {
  corsOrigins: string[];
  /** development and staging add `server_message` to error bodies. */
  nodeEnv: Config["nodeEnv"];
  /**
   * Reverse proxies in front of the app (`config.trustProxyHops`). Decides what `req.ip` is, which rate limits
   * count by: 0 (default) = the socket address, X-Forwarded-For is ignored; n = the n-th address from the right.
   */
  trustProxyHops?: number;
  /** The API routes: `routes` from routes/index.ts (src/index.ts), or a test router. */
  routes: Router;
};

/**
 * Builds the Express app. No listen() here, so tests can import it.
 * Order matters: cors → json → health → routes → 404 → error handler.
 */
export function createApp({ corsOrigins, nodeEnv, trustProxyHops = 0, routes }: AppOptions): Express {
  const app = express();

  // Never trust a forwarded address unless a proxy is configured: clients can send any X-Forwarded-For.
  app.set("trust proxy", trustProxyHops > 0 ? trustProxyHops : false);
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

  if (nodeEnv !== "production") {
    app.use("/docs", makeDocsRoutes());
  }

  app.use(routes);

  app.use(notFoundHandler);
  app.use(createErrorHandler({ exposeServerMessage: nodeEnv === "development" || nodeEnv === "staging" }));

  return app;
}
