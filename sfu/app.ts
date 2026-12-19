// SFU control API (PRD §9.2). createSfuApp builds the Express app without listening, like core-sim/app.ts.
import { createHash, timingSafeEqual } from "node:crypto";
import express, { Router, type ErrorRequestHandler, type Express, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { MEDIA_ROLES, SfuError, type MediaServer, type SfuErrorCode } from "./media";

export type RecordingHealth = { enabled: boolean; ffmpeg: boolean; pendingDeliveries: number };

export type SfuAppDeps = {
  media: MediaServer;
  apiKey: string;
  logError?: (message: string) => void;
  /** For /health. Default: recording off. */
  recordingHealth?: () => RecordingHealth;
};

const STATUS: Record<SfuErrorCode, number> = {
  NOT_FOUND: 404,
  CONFLICT: 409,
  BAD_REQUEST: 400,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

type ValidationIssue = { in: "params" | "body"; path: string; message: string };

class HttpValidationError extends Error {
  constructor(readonly details: ValidationIssue[]) {
    super("Invalid request");
  }
}

type RequestSchemas = { params?: z.ZodType; body?: z.ZodType };
type ParsedRequest<S extends RequestSchemas> = { [K in keyof S]: S[K] extends z.ZodType ? z.output<S[K]> : never };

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
    // Paths and rule messages only: never the offending values.
    for (const issue of result.error.issues) {
      issues.push({ in: part, path: issue.path.join("."), message: issue.message });
    }
  }
  if (issues.length > 0) throw new HttpValidationError(issues);
  return parsed as ParsedRequest<S>;
}

// Same alphabet and limit as the backend's CallUuid (seed data uses ids like "SIM-CALL-01").
const RoomParams = z.object({ callUuid: z.string().regex(/^[0-9A-Za-z-]{1,26}$/) });
const PeerParams = RoomParams.extend({ role: z.enum(MEDIA_ROLES as [string, ...string[]]) });
const TransportParams = PeerParams.extend({ id: z.string().min(1).max(64) });
const ConsumerParams = PeerParams.extend({ id: z.string().min(1).max(64) });

// mediasoup checks the content; here only "it is a JSON object".
const JsonObject = z.record(z.string(), z.unknown());
const CreateTransportBody = z.object({ direction: z.enum(["send", "recv"]) });
const ConnectBody = z.object({ dtlsParameters: JsonObject });
const ProduceBody = z.object({ rtpParameters: JsonObject });
const ConsumeBody = z.object({ rtpCapabilities: JsonObject });
// RECORDING_CONSENT.ID on the backend (NUMBER, identity).
const StartRecordingBody = z.object({ consentId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });

/** Constant-time comparison via equal-length SHA-256 digests. */
function matchesApiKey(expected: string, provided: string | undefined): boolean {
  if (!provided) return false;
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(provided).digest();
  return timingSafeEqual(a, b);
}

const asRole = (role: string) => role as (typeof MEDIA_ROLES)[number];

export function createSfuApp(deps: SfuAppDeps): Express {
  const { media } = deps;
  const logError = deps.logError ?? ((msg: string) => console.error(msg));
  const app = express();
  app.disable("x-powered-by");

  const recordingHealth = deps.recordingHealth ?? (() => ({ enabled: false, ffmpeg: false, pendingDeliveries: 0 }));

  app.get("/health", (_req, res) => {
    const { alive, total } = media.workerStatus();
    res
      .status(alive > 0 ? 200 : 503)
      .json({ status: alive > 0 ? "ok" : "degraded", workers: { alive, total }, recording: recordingHealth() });
  });

  const requireApiKey: RequestHandler = (req, res, next) => {
    if (!matchesApiKey(deps.apiKey, req.header("x-api-key"))) {
      res.status(401).json({ error: { code: "UNAUTHORIZED", message: "Invalid or missing X-API-Key" } });
      return;
    }
    next();
  };
  // Before the body parser: an unauthenticated caller costs us nothing.
  app.use(requireApiKey);
  app.use(express.json({ limit: "100kb" }));

  const rooms = Router();

  rooms.get("/", (_req, res) => {
    const uuids = media.listRooms();
    res.status(200).json({ count: uuids.length, rooms: uuids, held: media.listHeldRooms() });
  });

  rooms.put("/:callUuid", async (req, res) => {
    const { params } = parseRequest(req, { params: RoomParams });
    const { rtpCapabilities, created } = await media.openRoom(params.callUuid);
    res.status(created ? 201 : 200).json({ rtpCapabilities });
  });

  rooms.delete("/:callUuid", async (req, res) => {
    const { params } = parseRequest(req, { params: RoomParams });
    await media.closeRoom(params.callUuid);
    res.status(204).end();
  });

  rooms.post("/:callUuid/hold", async (req, res) => {
    const { params } = parseRequest(req, { params: RoomParams });
    await media.holdRoom(params.callUuid);
    res.status(204).end();
  });

  rooms.delete("/:callUuid/hold", async (req, res) => {
    const { params } = parseRequest(req, { params: RoomParams });
    await media.resumeRoom(params.callUuid);
    res.status(204).end();
  });


  rooms.put("/:callUuid/recording", async (req, res) => {
    const { params, body } = parseRequest(req, { params: RoomParams, body: StartRecordingBody });
    const { startedAt, created } = await media.startRecording(params.callUuid, body.consentId);
    res.status(created ? 201 : 200).json({ startedAt: startedAt.toISOString() });
  });

  rooms.delete("/:callUuid/recording", async (req, res) => {
    const { params } = parseRequest(req, { params: RoomParams });
    await media.stopRecording(params.callUuid);
    // The merge and the delivery to the backend run in the background.
    res.status(202).end();
  });

  rooms.get("/:callUuid/recording", (req, res) => {
    const { params } = parseRequest(req, { params: RoomParams });
    res.status(200).json(media.recordingState(params.callUuid));
  });

  rooms.get("/:callUuid/peers/:role", async (req, res) => {
    const { params } = parseRequest(req, { params: PeerParams });
    res.status(200).json(await media.peerState(params.callUuid, asRole(params.role)));
  });

  rooms.post("/:callUuid/peers/:role/transports", async (req, res) => {
    const { params, body } = parseRequest(req, { params: PeerParams, body: CreateTransportBody });
    res.status(201).json(await media.createTransport(params.callUuid, asRole(params.role), body.direction));
  });

  rooms.post("/:callUuid/peers/:role/transports/:id/connect", async (req, res) => {
    const { params, body } = parseRequest(req, { params: TransportParams, body: ConnectBody });
    await media.connectTransport(params.callUuid, asRole(params.role), params.id, body.dtlsParameters);
    res.status(204).end();
  });

  rooms.post("/:callUuid/peers/:role/transports/:id/restart-ice", async (req, res) => {
    const { params } = parseRequest(req, { params: TransportParams });
    res.status(200).json(await media.restartIce(params.callUuid, asRole(params.role), params.id));
  });

  rooms.post("/:callUuid/peers/:role/transports/:id/produce", async (req, res) => {
    const { params, body } = parseRequest(req, { params: TransportParams, body: ProduceBody });
    res.status(201).json(await media.produce(params.callUuid, asRole(params.role), params.id, body.rtpParameters));
  });

  rooms.post("/:callUuid/peers/:role/transports/:id/consume", async (req, res) => {
    const { params, body } = parseRequest(req, { params: TransportParams, body: ConsumeBody });
    const consumer = await media.consume(params.callUuid, asRole(params.role), params.id, body.rtpCapabilities);
    res.status(200).json({ consumer });
  });

  rooms.post("/:callUuid/peers/:role/consumers/:id/resume", async (req, res) => {
    const { params } = parseRequest(req, { params: ConsumerParams });
    await media.resumeConsumer(params.callUuid, asRole(params.role), params.id);
    res.status(204).end();
  });

  app.use("/rooms", rooms);

  app.use((_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
  });

  // Error handler. Never log req.body (it holds DTLS fingerprints and RTP parameters).
  const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof HttpValidationError) {
      res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Invalid request", details: err.details } });
      return;
    }
    if (err instanceof SfuError) {
      if (err.code === "INTERNAL_ERROR" || err.code === "SERVICE_UNAVAILABLE") {
        logError(`[sfu] ${req.method} ${req.path} -> ${STATUS[err.code]}: ${err.message}`);
      }
      res.status(STATUS[err.code]).json({ error: { code: err.code, message: err.message } });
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
    logError(`[sfu] ${req.method} ${req.path} -> 500: ${err instanceof Error ? err.message : "Unknown error"}`);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
  };
  app.use(errorHandler);

  return app;
}
