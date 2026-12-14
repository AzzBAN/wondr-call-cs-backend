// One leg = one producer of one role, written to one segment file <ROLE>-<epochMs>.ogg.
// The RTP packets come from a DirectTransport consumer, in this process: no re-encoding, no child process.
import { join } from "node:path";
import type { types as ms } from "mediasoup";
import type { MediaRole, SfuLog } from "../media";
import { errorLabel } from "./errors";
import type { SegmentInfo } from "./manifest";
import { createOggOpusWriter, type OggOpusWriter } from "./ogg-opus-writer";
import { parseRtp } from "./rtp";

/** The part of Bun's FileSink the leg uses (injectable so tests can simulate a full disk). */
export type SegmentSink = {
  write(bytes: Uint8Array): number | Promise<number>;
  flush(): number | Promise<number>;
  end(): number | Promise<number>;
};

export type LegEndReason = "producerclose" | "transportclose" | "closed" | "max-duration" | "disk-error";

export type LegRecorderOptions = {
  role: MediaRole;
  router: ms.Router;
  transport: ms.DirectTransport;
  producerId: string;
  dir: string;
  /** Recording start (epoch ms): the max duration counts from here. */
  recordingStartedAtMs: number;
  maxDurationMs: number;
  clock: () => number;
  log: SfuLog;
  /** The first packet arrived and the segment file was created. */
  onSegment(segment: SegmentInfo): void;
  /** A disk error ended this leg early. */
  onFailed?(): void;
  openSink?: (path: string) => SegmentSink;
};

export type LegRecorder = {
  readonly role: MediaRole;
  readonly packets: number;
  readonly bytes: number;
  readonly segment: SegmentInfo | null;
  readonly failed: boolean;
  readonly truncated: boolean;
  /** Resolves once the segment file is complete (EOS written, file closed). */
  readonly ended: Promise<LegEndReason>;
  /** Stops recording this leg. Idempotent. */
  close(): Promise<LegEndReason>;
};

const defaultOpenSink = (path: string): SegmentSink => Bun.file(path).writer({ highWaterMark: 64 * 1024 });

/** null when the router cannot consume the producer (it is gone, or its codec is not recordable). */
export async function startLegRecorder(opts: LegRecorderOptions): Promise<LegRecorder | null> {
  const { router, role, log, clock } = opts;
  if (!router.canConsume({ producerId: opts.producerId, rtpCapabilities: router.rtpCapabilities })) return null;
  const consumer = await opts.transport.consume({ producerId: opts.producerId, rtpCapabilities: router.rtpCapabilities });
  const openSink = opts.openSink ?? defaultOpenSink;

  let packets = 0;
  let bytes = 0;
  let segment: SegmentInfo | null = null;
  let sink: SegmentSink | null = null;
  let writer: OggOpusWriter | null = null;
  let failed = false;
  let truncated = false;
  let endReason: LegEndReason | null = null;
  const ended = Promise.withResolvers<LegEndReason>();

  const swallow = (r: number | Promise<number>) => {
    if (r instanceof Promise) r.catch(onDiskError);
  };

  function markFailed(err: unknown) {
    if (failed) return;
    failed = true;
    log.error(`recording leg ${role} disk error: ${errorLabel(err)}`);
    opts.onFailed?.();
  }

  function onDiskError(err: unknown) {
    markFailed(err);
    void finish("disk-error");
  }

  async function finish(reason: LegEndReason): Promise<LegEndReason> {
    if (endReason !== null) return ended.promise;
    endReason = reason;
    consumer.removeListener("rtp", onRtp);
    if (!consumer.closed) consumer.close();
    if (sink) {
      try {
        writer?.close();
      } catch (err) {
        markFailed(err);
      } finally {
        // Always release the file handle, even after a write error.
        try {
          await sink.end();
        } catch (err) {
          markFailed(err);
        }
      }
    }
    ended.resolve(reason);
    return reason;
  }

  function onRtp(buffer: Buffer) {
    if (endReason !== null) return;
    const now = clock();
    if (now - opts.recordingStartedAtMs >= opts.maxDurationMs) {
      truncated = true;
      void finish("max-duration");
      return;
    }
    const rtp = parseRtp(buffer);
    if (!rtp) return;
    try {
      if (!writer) {
        const file = `${role}-${now}.ogg`;
        sink = openSink(join(opts.dir, file));
        const s = sink;
        writer = createOggOpusWriter({
          sink: { write: (b) => swallow(s.write(b)), flush: () => swallow(s.flush()) },
          serial: (Math.random() * 0x1_0000_0000) >>> 0,
        });
        segment = { role, file, startedAtMs: now };
        opts.onSegment(segment);
      }
      if (writer.writePacket(rtp)) {
        packets++;
        bytes += rtp.payload.length;
      }
    } catch (err) {
      onDiskError(err);
    }
  }

  consumer.on("rtp", onRtp);
  consumer.on("producerclose", () => void finish("producerclose"));
  consumer.on("transportclose", () => void finish("transportclose"));

  return {
    role,
    get packets() {
      return packets;
    },
    get bytes() {
      return bytes;
    },
    get segment() {
      return segment;
    },
    get failed() {
      return failed;
    },
    get truncated() {
      return truncated;
    },
    ended: ended.promise,
    close: () => finish("closed"),
  };
}
