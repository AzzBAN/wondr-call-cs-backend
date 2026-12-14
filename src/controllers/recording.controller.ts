import { badRequest, unauthorized } from "../shared/app-error";
import type { RecordingUseCases } from "../use-cases/recording.use-cases";
import { CallUuidParams } from "./call.dto";
import { ok, staffIdOf, validateRequest, type BinaryController, type Controller, type HttpRequest } from "./http";
import {
  IngestRecordingHeaders,
  ListRecordingAccessQuery,
  ListRecordingsQuery,
  RecordingFailedBody,
  toPlaybackUrlResponse,
  toRecordingAccessResponse,
  toRecordingDetailResponse,
  toRecordingResponse,
  toStoredRecordingResponse,
} from "./recording.dto";

type HttpRecordingUseCase =
  | "ingestRecording"
  | "markRecordingFailed"
  | "listRecordings"
  | "getRecording"
  | "listRecordingAccess"
  | "issuePlaybackUrl"
  | "streamRecording";

export type RecordingController = Readonly<{
  /** POST /internal/sfu/recordings/:uuid: 201 when stored, 200 when the same file was already stored. */
  ingestRecording: Controller;
  /** POST /internal/sfu/recordings/:uuid/failed: 204. */
  markRecordingFailed: Controller;
  /** GET /api/recordings */
  listRecordings: Controller;
  /** GET /api/calls/:uuid/recording */
  getRecording: Controller;
  /** GET /api/calls/:uuid/recording/access */
  listRecordingAccess: Controller;
  /** GET /api/calls/:uuid/recording-url */
  issuePlaybackUrl: Controller;
  /** GET /api/recordings/:uuid/audio (bytes: routes/make-binary-callback.ts adds Range) */
  streamRecording: BinaryController;
}>;

const OPUS = "audio/ogg;codecs=opus";

/** The user agent, kept short: it is stored in the access trail. */
const userAgentOf = (req: HttpRequest) => req.headers["user-agent"]?.slice(0, 200) ?? null;

export function makeRecordingController(useCases: Pick<RecordingUseCases, HttpRecordingUseCase>): RecordingController {
  const controller: RecordingController = {
    async ingestRecording(req) {
      const { params } = validateRequest(req, { params: CallUuidParams });
      const headers = validateRequest({ ...req, query: req.headers }, { query: IngestRecordingHeaders }).query;
      const contentType = (req.headers["content-type"] ?? "").toLowerCase().replace(/\s+/g, "");
      // express.raw only fills the body for audio/ogg; anything else leaves it empty.
      if (contentType !== OPUS || !(req.body instanceof Uint8Array) || req.body.byteLength === 0) {
        throw badRequest(`The body must be a non-empty ${OPUS} recording`);
      }
      const { recording, created } = await useCases.ingestRecording({
        callUuid: params.uuid,
        consentId: headers["x-recording-consent-id"],
        body: req.body,
        mimeType: OPUS,
        sha256: headers["x-recording-sha256"],
        startedAt: headers["x-recording-started-at"],
        stoppedAt: headers["x-recording-stopped-at"],
        durationSec: headers["x-recording-duration-sec"],
        truncated: headers["x-recording-truncated"] === "1",
      });
      return { statusCode: created ? 201 : 200, body: toStoredRecordingResponse(recording) };
    },

    async markRecordingFailed(req) {
      const { params, body } = validateRequest(req, { params: CallUuidParams, body: RecordingFailedBody });
      await useCases.markRecordingFailed({ callUuid: params.uuid, ...body });
      return { statusCode: 204, body: null };
    },

    async listRecordings(req) {
      const { query } = validateRequest(req, { query: ListRecordingsQuery });
      const result = await useCases.listRecordings({
        from: query.from ?? null,
        to: query.to ?? null,
        agentId: query.agentId ?? null,
        includePurged: query.includePurged,
        page: query.page,
        pageSize: query.pageSize,
      });
      return ok({ ...result, items: result.items.map(toRecordingResponse) });
    },

    async getRecording(req) {
      const { params } = validateRequest(req, { params: CallUuidParams });
      return ok(toRecordingDetailResponse(await useCases.getRecording({ callUuid: params.uuid })));
    },

    async listRecordingAccess(req) {
      const { params, query } = validateRequest(req, { params: CallUuidParams, query: ListRecordingAccessQuery });
      const result = await useCases.listRecordingAccess({ callUuid: params.uuid, ...query });
      return ok({ ...result, items: result.items.map(toRecordingAccessResponse) });
    },

    async issuePlaybackUrl(req) {
      const { params } = validateRequest(req, { params: CallUuidParams });
      const playback = await useCases.issuePlaybackUrl({ callUuid: params.uuid, staffId: staffIdOf(req), clientIp: req.ip, userAgent: userAgentOf(req) });
      return ok(toPlaybackUrlResponse(playback));
    },

    async streamRecording(req) {
      const { params } = validateRequest(req, { params: CallUuidParams });
      // The policy checked the token for this call; fail closed if a route forgot the policy.
      if (req.recording === null || req.recording.callUuid !== params.uuid) throw unauthorized("Recording token required");
      return useCases.streamRecording({
        callUuid: params.uuid,
        staffId: req.recording.staffId,
        tokenId: req.recording.tokenId,
        clientIp: req.ip,
        userAgent: userAgentOf(req),
      });
    },
  };
  return Object.freeze(controller);
}
