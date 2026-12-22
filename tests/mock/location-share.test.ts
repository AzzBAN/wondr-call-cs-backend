import { describe, expect, test } from "bun:test";
import { makeLocationSharer, type ShareTarget, type SharedPosition } from "../../mock/location-share";

// "Bagikan lokasi" in the mobile mock: sharing is optional, so nothing here may block or break a call.

const POSITION: SharedPosition = { latitude: -6.2023, longitude: 106.8186, accuracy: 12, capturedAt: "2026-12-22T04:00:00.000Z" };
const CALL: ShareTarget = { uuid: "CALL-1", token: "call-token" };

function makeHarness(opts: { call?: ShareTarget | null; fail?: "locate" | "send" } = {}) {
  const sent: [ShareTarget, SharedPosition][] = [];
  const notices: [string, string][] = [];
  let call = opts.call ?? null;
  let locate: () => Promise<SharedPosition> = async () => {
    if (opts.fail === "locate") throw new Error("User denied Geolocation");
    return POSITION;
  };
  let now = 0;
  const sharer = makeLocationSharer({
    now: () => now,
    locate: () => locate(),
    currentCall: () => call,
    send: async (target, position) => {
      if (opts.fail === "send") throw new Error("429 RATE_LIMITED");
      sent.push([target, position]);
    },
    notify: (message, kind) => void notices.push([kind, message]),
  });
  return {
    sharer,
    sent,
    notices,
    advance: (ms: number) => void (now += ms),
    setCall: (c: ShareTarget | null) => void (call = c),
    setLocate: (fn: () => Promise<SharedPosition>) => void (locate = fn),
  };
}

describe("makeLocationSharer", () => {
  test("keeps a position shared before the call and sends it once when the call exists", async () => {
    const h = makeHarness();
    await h.sharer.share();
    expect(h.sent).toEqual([]);
    await h.sharer.flush(CALL);
    await h.sharer.flush({ uuid: "CALL-2", token: "t2" });
    expect(h.sent).toEqual([[CALL, POSITION]]);
  });

  test("drops a kept position that is older than a minute when the call starts", async () => {
    const h = makeHarness();
    await h.sharer.share();
    h.advance(60_001);
    await h.sharer.flush(CALL);
    await h.sharer.flush({ uuid: "CALL-2", token: "t2" });
    expect(h.sent).toEqual([]);
    expect(h.notices.at(-1)).toEqual(["warn", expect.stringContaining("kedaluwarsa")]);
  });

  test("still sends a kept position within a minute", async () => {
    const h = makeHarness();
    await h.sharer.share();
    h.advance(60_000);
    await h.sharer.flush(CALL);
    expect(h.sent).toEqual([[CALL, POSITION]]);
  });

  test("sends at once during a call and reports it", async () => {
    const h = makeHarness({ call: CALL });
    await h.sharer.share();
    expect(h.sent).toEqual([[CALL, POSITION]]);
    expect(h.sharer.sharedWith("CALL-1")).toBe(true);
    expect(h.sharer.sharedWith("CALL-2")).toBe(false);
  });

  test("sends to the call that started while the GPS was still searching", async () => {
    const h = makeHarness();
    let found!: (p: SharedPosition) => void;
    h.setLocate(() => new Promise((resolve) => (found = resolve)));
    const sharing = h.sharer.share();
    h.setCall(CALL);
    await h.sharer.flush(CALL);
    found(POSITION);
    await sharing;
    expect(h.sent).toEqual([[CALL, POSITION]]);
  });

  test("drops a position that arrives after its call ended", async () => {
    const h = makeHarness({ call: CALL });
    let found!: (p: SharedPosition) => void;
    h.setLocate(() => new Promise((resolve) => (found = resolve)));
    const sharing = h.sharer.share();
    h.setCall(null);
    found(POSITION);
    await sharing;
    await h.sharer.flush({ uuid: "CALL-2", token: "t2" });
    expect(h.sent).toEqual([]);
  });

  test("a denied or timed-out GPS only warns", async () => {
    const h = makeHarness({ fail: "locate" });
    await h.sharer.share();
    await h.sharer.flush(CALL);
    expect(h.sent).toEqual([]);
    expect(h.notices).toEqual([["warn", expect.stringContaining("User denied Geolocation")]]);
  });

  test("a failed request only warns and is not repeated on the next call", async () => {
    const h = makeHarness({ fail: "send" });
    await h.sharer.share();
    await h.sharer.flush(CALL);
    await h.sharer.flush(CALL);
    expect(h.notices.filter(([kind]) => kind === "warn")).toEqual([["warn", expect.stringContaining("RATE_LIMITED")]]);
    expect(h.sharer.sharedWith("CALL-1")).toBe(false);
  });
});
