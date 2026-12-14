import { describe, expect, test } from "bun:test";
import { recordingMode } from "../../../sfu/recording/mode";

const KEY = "webhook-key-0123456789";

describe("recordingMode (SFU startup rules)", () => {
  test("enabled + key + ffmpeg: everything runs, no warning", () => {
    expect(recordingMode({ enabled: true, webhookKey: KEY }, true)).toEqual({ armed: true, outbox: true, merge: true, warnings: [] });
  });

  test("missing/short webhook key: the SFU still starts, recording off (health enabled=false), one warning, no outbox", () => {
    const m = recordingMode({ enabled: true, webhookKey: null }, true);
    expect(m).toMatchObject({ armed: false, outbox: false, merge: false });
    expect(m.warnings).toHaveLength(1);
    expect(m.warnings[0]).toContain("SFU_WEBHOOK_KEY");
  });

  test("no ffmpeg: not armed, one warning, but the outbox still delivers what is on disk", () => {
    const m = recordingMode({ enabled: true, webhookKey: KEY }, false);
    expect(m).toMatchObject({ armed: false, outbox: true, merge: false });
    expect(m.warnings).toEqual(["ffmpeg not found (SFU_FFMPEG_PATH); call recording is disabled"]);
  });

  test("disabled by config: nothing armed, no warning; leftovers still merged and delivered", () => {
    expect(recordingMode({ enabled: false, webhookKey: KEY }, true)).toEqual({ armed: false, outbox: true, merge: true, warnings: [] });
    expect(recordingMode({ enabled: false, webhookKey: null }, false)).toEqual({ armed: false, outbox: false, merge: false, warnings: [] });
  });
});
