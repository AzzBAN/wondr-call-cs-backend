// Room-level recording: one DirectTransport, one leg per (role, producer), and the persisted manifest.
// media.ts drives it from inside the room's serialized queue; stop() hands the manifest to merge + delivery.
import type { types as ms } from "mediasoup";
import type { MediaRole, SfuLog } from "../media";
import { startLegRecorder, type LegRecorder, type SegmentSink } from "./leg-recorder";
import { errorLabel } from "./errors";
import { newManifest, readManifest, recordingDir, removeRecordingDir, writeManifest, type Manifest } from "./manifest";

const ROLES: readonly MediaRole[] = ["CALLER", "AGENT"];

export type RoomRecordingOptions = {
  callUuid: string;
  consentId: number;
  /** SFU_RECORDING_DIR. */
  root: string;
  router: ms.Router;
  maxDurationMs: number;
  clock: () => number;
  log: SfuLog;
  openSink?: (path: string) => SegmentSink;
};

export type LegSummary = { role: MediaRole; packets: number; bytes: number; segments: number };
export type RecordingStateView = { active: boolean; startedAt: string | null; legs: LegSummary[] };

export type RoomRecording = {
  readonly consentId: number;
  readonly startedAt: Date;
  /** Attaches a leg for this role's producer (a renewed producer starts a new segment). Never throws. */
  attach(role: MediaRole, producerId: string): Promise<void>;
  /** Closes every leg and persists state MERGING. Idempotent. */
  stop(): Promise<void>;
  view(): RecordingStateView;
};

export type OpenRoomRecordingResult =
  | { ok: true; recording: RoomRecording; resumed: boolean }
  | { ok: false; reason: "OTHER_CONSENT" | "BUSY" };

/**
 * Starts recording a room, or resumes the recording left by a crashed SFU process (same consent, state
 * RECORDING): the new segments are appended to the same directory, so the merge still produces one file.
 */
export async function openRoomRecording(opts: RoomRecordingOptions): Promise<OpenRoomRecordingResult> {
  const { callUuid, root, router, log, clock } = opts;
  const existing = await readManifest(root, callUuid);
  let manifest: Manifest;
  if (existing) {
    if (existing.consentId !== opts.consentId) return { ok: false, reason: "OTHER_CONSENT" };
    if (existing.state !== "RECORDING") return { ok: false, reason: "BUSY" };
    manifest = existing;
  } else {
    manifest = newManifest(callUuid, opts.consentId, new Date(clock()));
  }
  const dir = recordingDir(root, callUuid);
  // Transport first: a router that is closing must not leave a RECORDING manifest behind.
  const transport = await router.createDirectTransport();
  try {
    await writeManifest(root, manifest);
  } catch (err) {
    transport.close();
    if (!existing) await removeRecordingDir(root, callUuid).catch(() => undefined);
    throw err;
  }

  const startedAt = new Date(manifest.startedAt);
  const legs: { producerId: string; leg: LegRecorder }[] = [];
  let stopped = false;
  let capped = false;
  let stopping: Promise<void> | null = null;

  // Manifest writes run one after the other; a failed write is logged and the next one rewrites everything.
  let saving: Promise<void> = Promise.resolve();
  const persist = () => {
    saving = saving
      .then(() => writeManifest(root, manifest))
      .catch((err) => log.error(`recording manifest write failed: ${errorLabel(err)}`));
    return saving;
  };

  const recording: RoomRecording = {
    consentId: manifest.consentId,
    startedAt,

    async attach(role, producerId) {
      if (stopped || transport.closed) return;
      if (clock() - startedAt.getTime() >= opts.maxDurationMs) {
        capped = true;
        return;
      }
      if (legs.some((l) => l.producerId === producerId)) return;
      try {
        const leg = await startLegRecorder({
          role,
          router,
          transport,
          producerId,
          dir,
          recordingStartedAtMs: startedAt.getTime(),
          maxDurationMs: opts.maxDurationMs,
          clock,
          log,
          openSink: opts.openSink,
          onSegment: (segment) => {
            manifest.segments.push(segment);
            void persist();
          },
          onFailed: () => {
            manifest.degraded = true;
            void persist();
          },
        });
        if (!leg) return;
        if (stopped) {
          await leg.close();
          return;
        }
        legs.push({ producerId, leg });
      } catch (err) {
        // The producer may close while we attach; the live call must not care.
        log.warn(`recording leg ${role} not attached: ${errorLabel(err)}`);
      }
    },

    stop() {
      if (stopping) return stopping;
      stopped = true;
      const stoppedAt = new Date(clock());
      stopping = (async () => {
        await Promise.all(legs.map((l) => l.leg.close()));
        if (!transport.closed) transport.close();
        manifest.state = "MERGING";
        manifest.stoppedAt = stoppedAt.toISOString();
        manifest.truncated = manifest.truncated || capped || legs.some((l) => l.leg.truncated);
        manifest.degraded = manifest.degraded || legs.some((l) => l.leg.failed);
        await persist();
      })();
      return stopping;
    },

    view() {
      return {
        active: !stopped,
        startedAt: manifest.startedAt,
        legs: ROLES.map((role) => {
          const mine = legs.filter((l) => l.leg.role === role).map((l) => l.leg);
          return {
            role,
            packets: mine.reduce((n, l) => n + l.packets, 0),
            bytes: mine.reduce((n, l) => n + l.bytes, 0),
            segments: manifest.segments.filter((s) => s.role === role).length,
          };
        }),
      };
    },
  };

  return { ok: true, recording, resumed: existing !== null };
}
