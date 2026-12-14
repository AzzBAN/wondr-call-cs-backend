import express, { Router } from "express";
import type { RecordingController } from "../controllers/recording.controller";
import type { Policies } from "../policies/policies";
import { makeCallback } from "./make-callback";

type Deps = {
  controller: Pick<RecordingController, "ingestRecording" | "markRecordingFailed">;
  policies: Pick<Policies, "requireSfu">;
  /** RECORDING_MAX_BYTES: a bigger upload is a 413. */
  maxBytes: number;
};

/**
 * What the media server (sfu/) calls. Mounted at /internal/sfu/recordings, outside /api: only the internal
 * network may reach it (the reverse proxy must not publish /internal). `X-Api-Key` is checked before the body is read.
 */
export function makeInternalRoutes({ controller, policies, maxBytes }: Deps): Router {
  const router = Router();

  // The global express.json() ignores audio/ogg; this reads it as bytes (type matching ignores `;codecs=opus`).
  router.post("/:uuid", policies.requireSfu, express.raw({ type: "audio/ogg", limit: maxBytes }), makeCallback(controller.ingestRecording));
  router.post("/:uuid/failed", policies.requireSfu, makeCallback(controller.markRecordingFailed)); // { consentId, result, reason }

  return router;
}
