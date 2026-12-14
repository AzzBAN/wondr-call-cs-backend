// Which recording parts run, from the config and the ffmpeg check. Pure, so the startup rules are testable.

export type RecordingMode = {
  /** Rooms can be armed (PUT /rooms/:uuid/recording); /health recording.enabled. */
  armed: boolean;
  /** The outbox runs (resume + delivery): it needs the webhook key to reach the backend. */
  outbox: boolean;
  /** Stopped recordings can be merged (ffmpeg found). */
  merge: boolean;
  /** One startup warning per reason recording is off. */
  warnings: string[];
};

export function recordingMode(rec: { enabled: boolean; webhookKey: string | null }, ffmpeg: boolean): RecordingMode {
  const hasKey = rec.webhookKey !== null;
  const warnings: string[] = [];
  if (rec.enabled && !hasKey) warnings.push("SFU_WEBHOOK_KEY is missing or shorter than 16 characters; call recording is disabled");
  else if (rec.enabled && !ffmpeg) warnings.push("ffmpeg not found (SFU_FFMPEG_PATH); call recording is disabled");
  return { armed: rec.enabled && hasKey && ffmpeg, outbox: hasKey, merge: hasKey && ffmpeg, warnings };
}
