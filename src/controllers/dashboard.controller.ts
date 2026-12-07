import { unauthorized } from "../shared/app-error";
import type { DashboardEvent, DashboardSink } from "../use-cases/dashboard-stream";
import type { DashboardUseCases } from "../use-cases/dashboard.use-cases";
import { ListCallbacksQuery, toCallbackResponse, toDashboardAlertResponse, toDashboardSnapshotResponse } from "./dashboard.dto";
import { ok, staffIdOf, validateRequest, type Controller, type StreamController, type StreamFrame, type StreamSink } from "./http";

/** The dashboard use cases that have an HTTP route. `close` is for the app's own shutdown. */
type HttpDashboardUseCase = "getSnapshot" | "listCallbacks" | "openStream";

export type DashboardController = Readonly<{
  getSnapshot: Controller;
  listCallbacks: Controller;
  /** GET /api/dashboard/stream: server-sent events (routes/make-stream-callback.ts writes the frames). */
  openStream: StreamController;
}>;

export function makeDashboardController(useCases: Pick<DashboardUseCases, HttpDashboardUseCase>): DashboardController {
  const controller: DashboardController = {
    async getSnapshot() {
      return ok(toDashboardSnapshotResponse(await useCases.getSnapshot()));
    },

    async listCallbacks(req) {
      const { query } = validateRequest(req, { query: ListCallbacksQuery });
      const result = await useCases.listCallbacks({
        date: query.date ?? null,
        handled: query.handled ?? null,
        page: query.page,
        pageSize: query.pageSize,
      });
      return ok({ ...result, items: result.items.map(toCallbackResponse) });
    },

    async openStream(req, sink) {
      const staffId = staffIdOf(req);
      // A stream outlives the request check: without the token's expiry it could never end on time.
      if (req.tokenExpiresAt === null) throw unauthorized("Staff login required");
      return useCases.openStream({ staffId, tokenExpiresAt: req.tokenExpiresAt, sink: toDashboardSink(sink) });
    },
  };
  return Object.freeze(controller);
}

/**
 * Wraps the HTTP sink for the use case: events become frames. A frame is built once per event however many
 * viewers get it (one snapshot is about 20 KB of JSON and goes to every viewer).
 */
const frames = new WeakMap<DashboardEvent, StreamFrame>();

function toDashboardSink(sink: StreamSink): DashboardSink {
  const frameOf = (event: DashboardEvent): StreamFrame => {
    let frame = frames.get(event);
    if (!frame) {
      const data = event.type === "snapshot" ? toDashboardSnapshotResponse(event.snapshot) : toDashboardAlertResponse(event.alert);
      frame = { id: event.id, event: event.type, data: JSON.stringify(data) };
      frames.set(event, frame);
    }
    return frame;
  };
  return {
    send: (event) => sink.send(frameOf(event)),
    heartbeat: () => sink.comment("heartbeat"),
    backlogBytes: () => sink.backlogBytes(),
    end: () => sink.end(),
  };
}
