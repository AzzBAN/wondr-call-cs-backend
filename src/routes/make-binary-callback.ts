import type { RequestHandler } from "express";
import type { BinaryController } from "../controllers/http";
import { toHttpRequest } from "./make-callback";

/** The byte range a `Range` header asks for (both ends inclusive), "full" when there is none to honour, "invalid" for 416. */
export type ByteRange = { start: number; end: number } | "full" | "invalid";

/**
 * Parses one `bytes=` range against a body of `size` bytes: `a-b`, `a-` and `-n` (the last n bytes). A header we
 * cannot use as one range (another unit, several ranges, garbage) is ignored (the whole body, RFC 9110 §14.2);
 * a well-formed range that starts past the end is "invalid".
 */
export function parseRange(header: string | undefined, size: number): ByteRange {
  if (header === undefined) return "full";
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return "full";
  const [, first, last] = match as unknown as [string, string, string];
  if (first === "") {
    const suffix = Number(last); // the last `suffix` bytes
    if (suffix === 0 || size === 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (start >= size || (last !== "" && Number(last) < start)) return "invalid";
  return { start, end };
}

/**
 * Like make-callback.ts, for a response that is raw bytes (audio). Honours a single `Range` (206 with
 * `Content-Range`, 416 when unsatisfiable) so a player can seek. Never cached: the bytes are personal data.
 * Errors from the controller (410, 503...) still get the normal JSON body from error-handler.ts.
 */
export function makeBinaryCallback(controller: BinaryController): RequestHandler {
  return async (req, res, next) => {
    try {
      const { bytes, mimeType } = await controller(toHttpRequest(req));
      const size = bytes.byteLength;
      const range = parseRange(req.header("range"), size);

      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Disposition", "inline");
      res.setHeader("Content-Type", mimeType);

      if (range === "invalid") {
        res.status(416).setHeader("Content-Range", `bytes */${size}`);
        res.setHeader("Content-Length", "0");
        res.end();
        return;
      }
      if (range === "full") {
        res.status(200).setHeader("Content-Length", String(size));
        res.end(bytes);
        return;
      }
      const part = bytes.subarray(range.start, range.end + 1);
      res.status(206);
      res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      res.setHeader("Content-Length", String(part.byteLength));
      res.end(part);
    } catch (err) {
      next(err);
    }
  };
}
