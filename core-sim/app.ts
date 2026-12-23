import cors from "cors";
import express, {
  Router,
  type ErrorRequestHandler,
  type Express,
  type Request,
  type RequestHandler,
} from "express";
import { z } from "zod";
import {
  generateBlockRef,
  generateRefreshToken,
  maskAccountNumber,
  matchesApiKey,
  REFRESH_TOKEN_TTL_MS,
  sha256Hex,
  verifyCustomerPassword,
  type JwtSigner,
} from "./crypto";
import type { CoreStore } from "./store";

export type CoreSimAppDeps = {
  store: CoreStore;
  signer: JwtSigner;
  /** Optional X-API-Key required on /mb/**. When undefined, /mb/** is open for local dev. */
  apiKey?: string;
  /** Fallback password accepted only for SEED_PASSWORD_PLACEHOLDER rows. */
  devPassword?: string;
  corsOrigins: string[];
  clock?: () => Date;
  logError?: (message: string) => void;
};

type ValidationIssue = { in: "params" | "body"; path: string; message: string };

class HttpValidationError extends Error {
  constructor(readonly details: ValidationIssue[]) {
    super("Invalid request");
  }
}

type RequestSchemas = { params?: z.ZodType; body?: z.ZodType };
type ParsedRequest<S extends RequestSchemas> = {
  [K in keyof S]: S[K] extends z.ZodType ? z.output<S[K]> : never;
};

function parseRequest<S extends RequestSchemas>(req: Request, schemas: S): ParsedRequest<S> {
  const issues: ValidationIssue[] = [];
  const parsed: Partial<Record<keyof RequestSchemas, unknown>> = {};

  for (const part of ["params", "body"] as const) {
    const schema = schemas[part];
    if (!schema) continue;

    const result = schema.safeParse(req[part] ?? {});
    if (result.success) {
      parsed[part] = result.data;
      continue;
    }
    for (const issue of result.error.issues) {
      issues.push({ in: part, path: issue.path.join("."), message: issue.message });
    }
  }

  if (issues.length > 0) throw new HttpValidationError(issues);
  return parsed as ParsedRequest<S>;
}

const VerifyCustomerBody = z.object({
  phone: z.string().trim().min(1).max(20),
  birth_date: z.iso.date(),
  mother_maiden_name: z.string().trim().min(1).max(100),
});

const CifParams = z.object({
  cif: z.string().trim().min(1).max(20),
});

/** What "recent" means for the transaction check. */
const RECENT_TRANSACTION_LIMIT = 10;
const RECENT_TRANSACTION_DAYS = 90;

const LookupTransactionsBody = z.union([
  z.strictObject({ account_number: z.string().regex(/^\d{1,20}$/) }),
  z.strictObject({ card_last4: z.string().regex(/^\d{4}$/) }),
]);

const CardIdParams = z.object({
  id: z.coerce.number().int().positive(),
});

const BlockCardBody = z.object({
  cif: z.string().trim().min(1).max(20),
  reason: z.enum(["LOST", "STOLEN", "FRAUD", "OTHER"]),
  blocked_by_ref: z.string().trim().min(1).max(50),
  source_ref: z.string().trim().min(1).max(50),
});

const LoginBody = z.object({
  phone: z.string().trim().min(1).max(20),
  password: z.string().min(1).max(72),
  device_id: z.string().trim().min(1).max(64),
});

const RefreshBody = z.object({
  refresh_token: z.string().trim().min(1).max(256),
  device_id: z.string().trim().min(1).max(64),
});

const LogoutBody = z.object({
  refresh_token: z.string().trim().min(1).max(256),
});

function tokenResponse(
  signer: JwtSigner,
  customer: { wondrUserId: string; cif: string; fullName: string; phone: string },
  deviceId: string,
  refreshToken: string,
  now: Date,
) {
  const accessToken = signer.signAccessToken(
    {
      wondrUserId: customer.wondrUserId,
      cif: customer.cif,
      fullName: customer.fullName,
      phone: customer.phone,
      deviceId,
    },
    now,
  );
  return {
    access_token: accessToken,
    token_type: "Bearer" as const,
    expires_in: signer.accessTtlSec,
    refresh_token: refreshToken,
  };
}

/** Builds the Express 5 Wondr Core Simulator app without calling `.listen()`. */
export function createCoreSimApp(deps: CoreSimAppDeps): Express {
  const clock = deps.clock ?? (() => new Date());
  const logError = deps.logError ?? ((msg: string) => console.error(msg));
  const app = express();

  app.disable("x-powered-by");
  app.use(
    cors({
      origin: deps.corsOrigins,
      methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
      credentials: true,
      optionsSuccessStatus: 204,
    }),
  );
  app.use(express.json({ limit: "100kb" }));

  // Health endpoints
  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.get("/health/db", async (_req, res) => {
    try {
      const dbTime = await deps.store.ping();
      res.status(200).json({ status: "ok", db_time: dbTime.toISOString() });
    } catch (err) {
      logError(`[core-sim] GET /health/db -> 503: ${err instanceof Error ? err.message : "DB error"}`);
      res.status(503).json({ error: { code: "SERVICE_UNAVAILABLE", message: "Database unavailable" } });
    }
  });

  // Core Banking internal API (/mb/**)
  const mbRouter = Router();
  const requireApiKey: RequestHandler = (req, res, next) => {
    if (deps.apiKey !== undefined && !matchesApiKey(deps.apiKey, req.header("x-api-key"))) {
      res.status(401).json({ error: { code: "UNAUTHORIZED", message: "Invalid or missing X-API-Key" } });
      return;
    }
    next();
  };
  mbRouter.use(requireApiKey);

  mbRouter.post("/customers/verify", async (req, res) => {
    const { body } = parseRequest(req, { body: VerifyCustomerBody });
    const customer = await deps.store.verifyCustomer({
      phone: body.phone,
      birthDate: body.birth_date,
      motherMaidenName: body.mother_maiden_name,
    });
    if (!customer) {
      res.status(200).json({ match: false });
      return;
    }
    res.status(200).json({
      match: true,
      cif: customer.cif,
      wondr_user_id: customer.wondrUserId,
      full_name: customer.fullName,
      phone: customer.phone,
    });
  });

  mbRouter.get("/customers/:cif/cards", async (req, res) => {
    const { params } = parseRequest(req, { params: CifParams });
    const cards = await deps.store.listCardsByCif(params.cif);
    if (cards === null) {
      res.status(404).json({ error: { code: "NOT_FOUND", message: "Customer not found" } });
      return;
    }
    res.status(200).json(
      cards.map((card) => ({
        id: card.id,
        card_type: card.cardType,
        masked_number: card.maskedNumber,
        status: card.status,
        masked_account_number: maskAccountNumber(card.accountNumber),
      })),
    );
  });

  mbRouter.post("/customers/:cif/transactions/lookup", async (req, res) => {
    const { params, body } = parseRequest(req, { params: CifParams, body: LookupTransactionsBody });
    const result = await deps.store.findRecentTransactions({
      cif: params.cif,
      key: "account_number" in body ? { accountNumber: body.account_number } : { cardLast4: body.card_last4 },
      since: new Date(clock().getTime() - RECENT_TRANSACTION_DAYS * 86_400_000),
      limit: RECENT_TRANSACTION_LIMIT,
    });

    switch (result.outcome) {
      case "NOT_FOUND":
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Customer not found" } });
        return;
      case "NO_MATCH":
        res.status(200).json({ match: false });
        return;
      case "MATCH":
        res.status(200).json({
          match: true,
          transactions: result.transactions.map((t) => ({
            occurred_at: t.occurredAt.toISOString(),
            amount: t.amount,
            direction: t.direction,
            type: t.type,
            counterparty: t.counterparty,
          })),
        });
        return;
    }
  });

  mbRouter.post("/cards/:id/block", async (req, res) => {
    const { params, body } = parseRequest(req, { params: CardIdParams, body: BlockCardBody });
    const now = clock();
    const result = await deps.store.blockCard({
      cardId: params.id,
      cif: body.cif,
      reason: body.reason,
      blockedByRef: body.blocked_by_ref,
      sourceRef: body.source_ref,
      blockRef: generateBlockRef(now),
      now,
    });

    switch (result.outcome) {
      case "BLOCKED":
        res.status(200).json({ block_ref: result.blockRef, blocked_at: result.blockedAt.toISOString() });
        return;
      case "FORBIDDEN":
        res.status(403).json({ error: { code: "FORBIDDEN", message: "Card does not belong to this CIF" } });
        return;
      case "NOT_FOUND":
        res.status(404).json({ error: { code: "NOT_FOUND", message: "Card not found" } });
        return;
      case "ALREADY_BLOCKED":
        res.status(409).json({ error: { code: "CONFLICT", message: "Card is already blocked" } });
        return;
    }
  });

  app.use("/mb", mbRouter);

  // Wondr Auth API (/wondr/**)
  const wondrRouter = Router();

  wondrRouter.get("/.well-known/jwks.json", (_req, res) => {
    res.status(200).json(deps.signer.jwks());
  });

  wondrRouter.post("/auth/login", async (req, res) => {
    const { body } = parseRequest(req, { body: LoginBody });
    const customer = await deps.store.findCustomerByPhone(body.phone);
    if (
      !customer ||
      !customer.isActive ||
      customer.wondrUserId === null ||
      !(await verifyCustomerPassword(body.password, customer.passwordHash, deps.devPassword))
    ) {
      res.status(401).json({ error: { code: "INVALID_CREDENTIALS", message: "Invalid phone or password" } });
      return;
    }

    const now = clock();
    const refreshToken = generateRefreshToken();
    await deps.store.createRefreshToken({
      customerId: customer.id,
      tokenHash: sha256Hex(refreshToken),
      deviceId: body.device_id,
      expiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_MS),
      now,
    });

    res.status(200).json(
      tokenResponse(
        deps.signer,
        {
          wondrUserId: customer.wondrUserId,
          cif: customer.cif,
          fullName: customer.fullName,
          phone: customer.phone,
        },
        body.device_id,
        refreshToken,
        now,
      ),
    );
  });

  wondrRouter.post("/auth/refresh", async (req, res) => {
    const { body } = parseRequest(req, { body: RefreshBody });
    const now = clock();
    const nextRefreshToken = generateRefreshToken();

    const result = await deps.store.rotateRefreshToken({
      oldTokenHash: sha256Hex(body.refresh_token),
      newTokenHash: sha256Hex(nextRefreshToken),
      deviceId: body.device_id,
      newExpiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_MS),
      now,
    });

    if (result.outcome !== "ROTATED") {
      res.status(401).json({
        error: {
          code: "INVALID_REFRESH_TOKEN",
          message: "Refresh token is invalid, expired, or revoked",
        },
      });
      return;
    }

    res.status(200).json(tokenResponse(deps.signer, result.customer, body.device_id, nextRefreshToken, now));
  });

  wondrRouter.post("/auth/logout", async (req, res) => {
    const { body } = parseRequest(req, { body: LogoutBody });
    await deps.store.revokeRefreshToken({
      tokenHash: sha256Hex(body.refresh_token),
      now: clock(),
    });
    res.status(200).json({ revoked: true });
  });

  app.use("/wondr", wondrRouter);

  // 404 handler
  app.use((_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
  });

  // Error handler (never log req.body or response bodies)
  const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    if (err instanceof HttpValidationError) {
      res.status(400).json({
        error: { code: "VALIDATION_ERROR", message: "Invalid request", details: err.details },
      });
      return;
    }

    const bodyParserType = (err as { type?: unknown } | null)?.type;
    if (bodyParserType === "entity.parse.failed") {
      res.status(400).json({ error: { code: "BAD_REQUEST", message: "Malformed JSON body" } });
      return;
    }
    if (bodyParserType === "entity.too.large") {
      res.status(413).json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Request body too large" } });
      return;
    }

    const message = err instanceof Error ? err.message : "Unknown error";
    logError(`[core-sim] ${req.method} ${req.path} -> 500: ${message}`);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
  };
  app.use(errorHandler);

  return app;
}
