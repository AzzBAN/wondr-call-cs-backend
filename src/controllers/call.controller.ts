import { badRequest, forbidden } from "../shared/app-error";
import type { CallUseCases } from "../use-cases/call.use-cases";
import type { RealtimeUseCases } from "../use-cases/realtime.use-cases";
import { ForceOfflineBody, StaffIdParams, toStaffResponse } from "./staff.dto";
import {
  BlockCardBody,
  CallCardParams,
  CallUuidParams,
  CheckTransactionsBody,
  DecideTransactionCheckBody,
  EndCallBody,
  ListCallSessionsQuery,
  ReportFraudBody,
  ShareLocationBody,
  StartCallBody,
  toCallerCallResponse,
  toCallEventResponse,
  toCallResponse,
  toCardBlockedResponse,
  toCardResponse,
  toQueuePositionResponse,
  toSessionResponse,
  toShareLocationResponse,
  toTransactionCheckResponse,
  toTransactionDecisionResponse,
  toVerificationResponse,
  UpdateNotesBody,
  VerifyCallerBody,
} from "./call.dto";
import { callerOf, created, ok, staffIdOf, staffRoleOf, validateRequest, type Controller } from "./http";

/** The call use cases that have an HTTP route. The rest (dispatch, sweeps, media events) are for the app's own wiring. */
type HttpCallUseCase =
  | "startCall"
  | "getQueuePosition"
  | "cancelCall"
  | "hangUpCall"
  | "shareLocation"
  | "listCalls"
  | "getCall"
  | "listCallEvents"
  | "answerCall"
  | "rejectCall"
  | "endCall"
  | "holdCall"
  | "resumeCall"
  | "updateCallNotes"
  | "verifyCaller"
  | "checkTransactions"
  | "decideTransactionCheck"
  | "listCallerCards"
  | "blockCard"
  | "reportFraud"
  | "cancelCallAsSupervisor"
  | "forceAgentOffline";

/** One handler per HTTP use case, same name. Identity comes from the policy (req.caller / req.staffId / req.staffRole), never the body. */
export type CallController = Readonly<Record<HttpCallUseCase, Controller>>;

export function makeCallController(useCases: Pick<CallUseCases, HttpCallUseCase>, realtime: Pick<RealtimeUseCases, "issueSession">): CallController {
  const controller: CallController = {
    // ---- caller (wondr app): responses hide agent ids, notes and verification internals

    async startCall(req) {
      const caller = callerOf(req);
      // A call token only continues the call it was issued for.
      if (caller.type === "CALL_TOKEN") throw forbidden("A call token cannot start a new call");
      const { body } = validateRequest(req, { body: StartCallBody });
      if (caller.type === "GUEST" && body.context !== undefined) throw badRequest("Only a logged-in customer can send call context");
      const call = await useCases.startCall({ caller, callReason: body.callReason, context: body.context });
      // The session (call token + TURN credentials) is how the app connects to signaling right away.
      const session = await realtime.issueSession({ actor: { type: "CALLER", caller }, call });
      return created({ ...toCallerCallResponse(call), session: toSessionResponse(session) });
    },

    async getQueuePosition(req) {
      const caller = callerOf(req);
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok(toQueuePositionResponse(await useCases.getQueuePosition({ caller, uuid: params.uuid })));
    },

    async cancelCall(req) {
      const caller = callerOf(req);
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok(toCallerCallResponse(await useCases.cancelCall({ caller, uuid: params.uuid })));
    },

    async hangUpCall(req) {
      const caller = callerOf(req);
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok(toCallerCallResponse(await useCases.hangUpCall({ caller, uuid: params.uuid })));
    },

    async shareLocation(req) {
      const caller = callerOf(req);
      const { params, body } = validateRequest(req, { params: CallUuidParams, body: ShareLocationBody });
      const location = { ...body, accuracy: body.accuracy ?? null, capturedAt: new Date(body.capturedAt) };
      return ok(toShareLocationResponse(await useCases.shareLocation({ caller, uuid: params.uuid, location })));
    },

    // ---- staff (dashboard)

    async listCalls(req) {
      const { query } = validateRequest(req, { query: ListCallSessionsQuery });
      const { q, status, page, pageSize } = query;
      const result = await useCases.listCalls({ q: q || null, status: status ?? null, page, pageSize });
      return ok({ ...result, items: result.items.map(toCallResponse) });
    },

    async getCall(req) {
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok(toCallResponse(await useCases.getCall({ uuid: params.uuid })));
    },

    async listCallEvents(req) {
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok((await useCases.listCallEvents({ uuid: params.uuid })).map(toCallEventResponse));
    },

    // ---- supervisor / admin

    async cancelCallAsSupervisor(req) {
      const staffId = staffIdOf(req);
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok(toCallResponse(await useCases.cancelCallAsSupervisor({ staffId, uuid: params.uuid })));
    },

    async forceAgentOffline(req) {
      const staffId = staffIdOf(req);
      const role = staffRoleOf(req);
      // The route allows SUPERVISOR and ADMIN; the use case's actor type says so too.
      if (role !== "SUPERVISOR" && role !== "ADMIN") throw forbidden("Your role is not allowed to do this");
      const { params, body } = validateRequest(req, { params: StaffIdParams, body: ForceOfflineBody });
      const agent = await useCases.forceAgentOffline({ actor: { staffId, role }, agentId: params.id, endActiveCall: body.endActiveCall });
      return ok(toStaffResponse(agent));
    },

    // ---- agent

    async answerCall(req) {
      const agentId = staffIdOf(req);
      const { params } = validateRequest(req, { params: CallUuidParams });
      const call = await useCases.answerCall({ agentId, uuid: params.uuid });
      const session = await realtime.issueSession({ actor: { type: "AGENT", agentId }, call });
      return ok({ ...toCallResponse(call), session: toSessionResponse(session) });
    },

    async rejectCall(req) {
      const agentId = staffIdOf(req);
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok(toCallResponse(await useCases.rejectCall({ agentId, uuid: params.uuid })));
    },

    async endCall(req) {
      const agentId = staffIdOf(req);
      const { params, body } = validateRequest(req, { params: CallUuidParams, body: EndCallBody });
      return ok(toCallResponse(await useCases.endCall({ agentId, uuid: params.uuid, notes: body.notes })));
    },

    async holdCall(req) {
      const agentId = staffIdOf(req);
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok(toCallResponse(await useCases.holdCall({ agentId, uuid: params.uuid })));
    },

    async resumeCall(req) {
      const agentId = staffIdOf(req);
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok(toCallResponse(await useCases.resumeCall({ agentId, uuid: params.uuid })));
    },


    async updateCallNotes(req) {
      const agentId = staffIdOf(req);
      const { params, body } = validateRequest(req, { params: CallUuidParams, body: UpdateNotesBody });
      return ok(toCallResponse(await useCases.updateCallNotes({ agentId, uuid: params.uuid, notes: body.notes })));
    },

    // Answers are forwarded to core banking and never echoed back.
    async verifyCaller(req) {
      const agentId = staffIdOf(req);
      const { params, body } = validateRequest(req, { params: CallUuidParams, body: VerifyCallerBody });
      return ok(toVerificationResponse(await useCases.verifyCaller({ agentId, uuid: params.uuid, answers: body })));
    },

    // The list is for this agent's screen only; the key is forwarded to core banking and never echoed back.
    async checkTransactions(req) {
      const agentId = staffIdOf(req);
      const { params, body } = validateRequest(req, { params: CallUuidParams, body: CheckTransactionsBody });
      return ok(toTransactionCheckResponse(await useCases.checkTransactions({ agentId, uuid: params.uuid, key: body })));
    },

    async decideTransactionCheck(req) {
      const agentId = staffIdOf(req);
      const { params, body } = validateRequest(req, { params: CallUuidParams, body: DecideTransactionCheckBody });
      return ok(toTransactionDecisionResponse(await useCases.decideTransactionCheck({ agentId, uuid: params.uuid, confirmed: body.confirmed })));
    },

    async listCallerCards(req) {
      const agentId = staffIdOf(req);
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok((await useCases.listCallerCards({ agentId, uuid: params.uuid })).map(toCardResponse));
    },

    async blockCard(req) {
      const agentId = staffIdOf(req);
      const { params, body } = validateRequest(req, { params: CallCardParams, body: BlockCardBody });
      const blocked = await useCases.blockCard({ agentId, uuid: params.uuid, cardId: params.cardId, reason: body.reason });
      return ok(toCardBlockedResponse(blocked));
    },

    async reportFraud(req) {
      const agentId = staffIdOf(req);
      const { params, body } = validateRequest(req, { params: CallUuidParams, body: ReportFraudBody });
      return ok(toCallResponse(await useCases.reportFraud({ agentId, uuid: params.uuid, summary: body.summary })));
    },
  };
  return Object.freeze(controller);
}
