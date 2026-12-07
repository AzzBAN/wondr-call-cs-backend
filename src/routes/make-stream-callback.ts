import type { RequestHandler } from "express";
import type { StreamController, StreamHandle, StreamSink } from "../controllers/http";
import { toHttpRequest } from "./make-callback";

/**
 * Like make-callback.ts, for a response that stays open as server-sent events (a long response does not fit
 * makeCallback). The headers go out with the first frame, so a failure before that (nothing to show, bad token
 * checks) still gets the normal JSON error from error-handler.ts. When the client goes away, the controller's
 * handle is closed and everything held for the stream is released.
 */
export function makeStreamCallback(controller: StreamController): RequestHandler {
  return async (req, res, next) => {
    let handle: StreamHandle | null = null;
    let gone = false;
    let started = false;

    const writable = () => !gone && !res.destroyed && !res.writableEnded;
    const write = (chunk: string) => {
      if (!writable()) throw new Error("The client is gone");
      if (!started) {
        started = true;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          // Tell nginx and friends not to hold the events back.
          "X-Accel-Buffering": "no",
        });
        req.socket.setNoDelay(true);
      }
      res.write(chunk);
    };
    const sink: StreamSink = {
      send: ({ id, event, data }) => write(`id: ${id}\nevent: ${event}\ndata: ${data}\n\n`),
      comment: (text) => write(`: ${text}\n\n`),
      backlogBytes: () => res.writableLength,
      end: () => void res.end(),
    };

    const release = () => {
      gone = true;
      handle?.close();
    };
    res.on("close", release);
    // A socket error must not escape as an uncaught exception: the process exits on those.
    res.on("error", release);

    try {
      handle = await controller({ ...toHttpRequest(req), tokenExpiresAt: req.staffTokenExpiresAt ?? null }, sink);
    } catch (err) {
      if (gone) return;
      if (started) return void res.end(); // too late for a JSON error body
      return next(err);
    }
    // The client left while the first snapshot was being computed.
    if (gone) handle.close();
  };
}
