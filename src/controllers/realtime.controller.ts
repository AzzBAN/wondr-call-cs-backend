import { forbidden } from "../shared/app-error";
import type { RealtimeUseCases, SessionActor } from "../use-cases/realtime.use-cases";
import { CallUuidParams, toCallerCallResponse, toCallResponse, toSessionResponse, toTurnCredentialsResponse } from "./call.dto";
import { ok, staffIdOf, staffRoleOf, validateRequest, type Controller, type HttpRequest } from "./http";

export type RealtimeController = Readonly<{
  /** POST /api/calls/:uuid/session */
  createCallSession: Controller;
  /** GET /api/turn-credentials */
  getTurnCredentials: Controller;
}>;

/** The caller, or the AGENT whose staff token the policy checked. Never the body. */
function sessionActorOf(req: HttpRequest): SessionActor {
  if (req.caller !== null) return { type: "CALLER", caller: req.caller };
  const agentId = staffIdOf(req);
  if (staffRoleOf(req) !== "AGENT") throw forbidden("Only the caller or the agent of a call can do this");
  return { type: "AGENT", agentId };
}

export function makeRealtimeController(useCases: Pick<RealtimeUseCases, "createCallSession" | "getTurnCredentials">): RealtimeController {
  const controller: RealtimeController = {
    async createCallSession(req) {
      const actor = sessionActorOf(req);
      const { params } = validateRequest(req, { params: CallUuidParams });
      if (actor.type === "CALLER") {
        const { call, session } = await useCases.createCallSession({ actor, uuid: params.uuid });
        // The caller never sees agent ids or notes.
        return ok({ call: toCallerCallResponse(call), session: toSessionResponse(session) });
      }
      const { call, session } = await useCases.createCallSession({ actor, uuid: params.uuid });
      return ok({ call: toCallResponse(call), session: toSessionResponse(session) });
    },

    async getTurnCredentials(req) {
      return ok(toTurnCredentialsResponse(await useCases.getTurnCredentials({ actor: sessionActorOf(req) })));
    },
  };
  return Object.freeze(controller);
}
