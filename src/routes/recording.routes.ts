import { Router } from "express";
import type { RecordingController } from "../controllers/recording.controller";
import type { Policies } from "../policies/policies";
import { makeBinaryCallback } from "./make-binary-callback";
import { makeCallback } from "./make-callback";
import { noStore } from "./realtime.routes";

type Deps = {
  controller: RecordingController;
  policies: Pick<Policies, "requireStaff" | "requireRecordingToken">;
};

/**
 * Recording library and playback. Mounted at /api/recordings.
 * The audio takes a short-lived token in `?token=` (an `<audio>` element cannot send `Authorization`); it is
 * for one call and one staff member, and is never logged.
 */
export function makeRecordingRoutes({ controller, policies }: Deps): Router {
  const router = Router();

  router.get("/", policies.requireStaff("SUPERVISOR", "ADMIN"), makeCallback(controller.listRecordings)); // ?from&to&agentId&includePurged&page&pageSize
  router.get("/:uuid/audio", noStore, policies.requireRecordingToken, makeBinaryCallback(controller.streamRecording)); // Range

  return router;
}

/** The recording of one call. Mounted at /api/calls, next to the call routes (PRD §8). */
export function makeCallRecordingRoutes({ controller, policies }: Deps): Router {
  const router = Router();
  const viewers = policies.requireStaff("SUPERVISOR", "ADMIN");

  router.get("/:uuid/recording", viewers, makeCallback(controller.getRecording));
  router.get("/:uuid/recording/access", viewers, makeCallback(controller.listRecordingAccess)); // ?page&pageSize
  // Handing out a playback link is a SUPERVISOR power only (R4): an ADMIN manages accounts, not customer audio.
  router.get("/:uuid/recording-url", noStore, policies.requireStaff("SUPERVISOR"), makeCallback(controller.issuePlaybackUrl));

  return router;
}
