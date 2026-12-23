import { describe, expect, test } from "bun:test";
import { makeCallConnections, type CallConnectionEffects, type PeerChange } from "../../src/signaling/call-connections";
import { setupLogger } from "../../src/shared/logger";
import { deferred, makeFakeTimers } from "./helpers";

setupLogger("silent");

const GRACE = 45_000;
const U = "CALL-1";

/** The reconnect matrix of PRD §4.4.C, driven with a hand-moved clock and use cases that only write down what they were asked. */
function make(o: { sfuConnected?: boolean | (() => boolean | Promise<boolean>); fail?: (name: string) => unknown } = {}) {
  const timers = makeFakeTimers();
  const log: string[] = [];
  const changes: PeerChange[] = [];
  const sfu = { connected: typeof o.sfuConnected === "boolean" ? o.sfuConnected : false };
  const effects: CallConnectionEffects = {
    recordSignalingDisconnected: async ({ uuid, role }) => (await o.fail?.("sigDown"), void log.push(`sigDown:${uuid}:${role}`)),
    recordSignalingReconnected: async ({ uuid, role }) => (await o.fail?.("sigUp"), void log.push(`sigUp:${uuid}:${role}`)),
    recordMediaConnected: async ({ uuid, role, candidateType, reconnected }) => (await o.fail?.("mediaUp"), void log.push(`mediaUp:${uuid}:${role}:${candidateType}:${reconnected}`)),
    recordMediaDisconnected: async ({ uuid, role }) => (await o.fail?.("mediaDown"), void log.push(`mediaDown:${uuid}:${role}`)),
    failCall: async ({ uuid, reason }) => (await o.fail?.("fail"), void log.push(`fail:${uuid}:${reason}`), null),
    isMediaConnected: async ({ uuid, role }) => (log.push(`ask:${uuid}:${role}`), typeof o.sfuConnected === "function" ? o.sfuConnected() : sfu.connected),
  };
  const tracker = makeCallConnections({
    effects,
    timers,
    graceMs: GRACE,
    sleep: async () => {},
    onPeerChange: (c) => void changes.push(c),
  });
  const settle = () => tracker.idle();
  return { tracker, timers, log, changes, sfu, settle };
}

describe("case 1: the socket drops, audio stays", () => {
  test("the last socket of a side dropping during ONGOING is recorded and starts the grace timer; coming back in time is recorded and cancels it", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.socketLeft(U, "CALLER");
    await settle();
    expect(log).toEqual([`sigDown:${U}:CALLER`]);
    expect(timers.pending).toBe(1);

    timers.advance(GRACE - 1);
    tracker.socketJoined(U, "CALLER", "ONGOING");
    await settle();
    expect(log).toEqual([`sigDown:${U}:CALLER`, `sigUp:${U}:CALLER`]);
    timers.advance(GRACE * 3);
    await settle();
    expect(log).toHaveLength(2); // never failed
    expect(timers.pending).toBe(0);
  });

  test("with several sockets (tabs), only the last one leaving counts", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "AGENT", "ONGOING");
    tracker.socketJoined(U, "AGENT", "ONGOING");
    tracker.socketLeft(U, "AGENT");
    await settle();
    expect(log).toEqual([]);
    expect(timers.pending).toBe(0);
    tracker.socketLeft(U, "AGENT");
    await settle();
    expect(log).toEqual([`sigDown:${U}:AGENT`]);
  });

  test("a socket that only came back after the timer fired but the SFU still hears the audio: wait another grace period, then fail when the audio is gone", async () => {
    let flowing = true;
    const { tracker, timers, log, settle } = make({ sfuConnected: () => flowing });
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.socketLeft(U, "CALLER");
    timers.advance(GRACE);
    await settle();
    expect(log).toEqual([`sigDown:${U}:CALLER`, `ask:${U}:CALLER`]);
    expect(timers.pending).toBe(1); // armed again

    flowing = false;
    timers.advance(GRACE);
    await settle();
    expect(log.at(-1)).toBe(`fail:${U}:connection lost: CALLER signaling`);
  });

  test("an unreachable SFU counts as audio not flowing", async () => {
    const { tracker, timers, log, settle } = make({ sfuConnected: async () => Promise.reject(new Error("down")) });
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.socketLeft(U, "CALLER");
    timers.advance(GRACE);
    await settle();
    expect(log.at(-1)).toStartWith("fail:");
  });
});

describe("case 2: the audio drops, the socket stays", () => {
  test("media_disconnected is recorded and starts the timer; media_connected records the reconnect with the new candidate type", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.mediaConnected(U, "CALLER", "DIRECT");
    tracker.mediaDisconnected(U, "CALLER");
    timers.advance(10_000);
    tracker.mediaConnected(U, "CALLER", "RELAY");
    await settle();
    expect(log).toEqual([`mediaUp:${U}:CALLER:DIRECT:false`, `mediaDown:${U}:CALLER`, `mediaUp:${U}:CALLER:RELAY:true`]);
    timers.advance(GRACE * 2);
    await settle();
    expect(log).toHaveLength(3);
    expect(timers.pending).toBe(0);
  });

  test("media that never comes back within the grace period fails the call, without asking the SFU", async () => {
    const { tracker, timers, log, settle } = make({ sfuConnected: true });
    tracker.socketJoined(U, "AGENT", "ONGOING");
    tracker.mediaConnected(U, "AGENT", "DIRECT");
    tracker.mediaDisconnected(U, "AGENT");
    timers.advance(GRACE);
    await settle();
    expect(log.at(-1)).toBe(`fail:${U}:connection lost: AGENT media`);
    expect(log.some((l) => l.startsWith("ask:"))).toBe(false);
  });

  test("a repeated media_connected with the same candidate type, or media_disconnected while already down, records nothing more", async () => {
    const { tracker, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.mediaConnected(U, "CALLER", "DIRECT");
    tracker.mediaConnected(U, "CALLER", "DIRECT");
    tracker.mediaDisconnected(U, "CALLER");
    tracker.mediaDisconnected(U, "CALLER");
    await settle();
    expect(log).toEqual([`mediaUp:${U}:CALLER:DIRECT:false`, `mediaDown:${U}:CALLER`]);
  });

  test("a new candidate type while up (switch to relay) is recorded as a reconnect", async () => {
    const { tracker, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.mediaConnected(U, "CALLER", "DIRECT");
    tracker.mediaConnected(U, "CALLER", "RELAY");
    await settle();
    expect(log).toEqual([`mediaUp:${U}:CALLER:DIRECT:false`, `mediaUp:${U}:CALLER:RELAY:true`]);
  });
});

describe("case 3: both drop", () => {
  test("socket and media gone: the call fails when the socket timer fires, without asking the SFU (media is known to be down)", async () => {
    const { tracker, timers, log, settle } = make({ sfuConnected: true });
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.mediaConnected(U, "CALLER", "DIRECT");
    tracker.mediaDisconnected(U, "CALLER");
    tracker.socketLeft(U, "CALLER");
    timers.advance(GRACE);
    await settle();
    expect(log.filter((l) => l.startsWith("fail:"))).toHaveLength(1);
    expect(log.some((l) => l.startsWith("ask:"))).toBe(false);
  });

  test("socket back first, media back within the grace period: no failure", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.mediaConnected(U, "CALLER", "DIRECT");
    tracker.mediaDisconnected(U, "CALLER");
    tracker.socketLeft(U, "CALLER");
    timers.advance(20_000);
    tracker.socketJoined(U, "CALLER", "ONGOING");
    timers.advance(10_000);
    tracker.mediaConnected(U, "CALLER", "RELAY");
    timers.advance(GRACE * 2);
    await settle();
    expect(log.some((l) => l.startsWith("fail:"))).toBe(false);
  });

  test("both sides drop and expire together: failCall runs only once", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.socketJoined(U, "AGENT", "ONGOING");
    tracker.socketLeft(U, "CALLER");
    tracker.socketLeft(U, "AGENT");
    timers.advance(GRACE);
    await settle();
    expect(log.filter((l) => l.startsWith("fail:"))).toHaveLength(1);
  });
});

describe("case 4: a side that dropped before the call was ongoing", () => {
  test("nothing is recorded while QUEUED or RINGING; the timer starts when the call becomes ONGOING", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "QUEUED");
    tracker.socketLeft(U, "CALLER");
    timers.advance(GRACE * 2);
    await settle();
    expect(log).toEqual([]);
    expect(timers.pending).toBe(0);

    tracker.callStatus(U, "RINGING");
    expect(timers.pending).toBe(0);
    tracker.callStatus(U, "ONGOING");
    await settle();
    expect(log).toEqual([`sigDown:${U}:CALLER`]);
    expect(timers.pending).toBe(1);
    timers.advance(GRACE);
    await settle();
    expect(log.at(-1)).toStartWith(`fail:${U}`);
  });

  test("a side that came back before the call became ONGOING leaves no trace", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "QUEUED");
    tracker.socketLeft(U, "CALLER");
    tracker.socketJoined(U, "CALLER", "QUEUED");
    tracker.callStatus(U, "ONGOING");
    await settle();
    expect(log).toEqual([]);
    expect(timers.pending).toBe(0);
  });

  test("a side that never connected a socket is not tracked, so REST-only use is never failed", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "AGENT", "RINGING"); // only the agent has a socket
    tracker.callStatus(U, "ONGOING");
    timers.advance(GRACE * 5);
    await settle();
    expect(log).toEqual([]);
    expect(tracker.peerState(U, "CALLER")).toEqual({ signaling: "DISCONNECTED", media: "UNKNOWN" });
  });
});

describe("a call that is over", () => {
  test("a final status cancels every timer and later events record nothing", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.socketJoined(U, "AGENT", "ONGOING");
    tracker.socketLeft(U, "CALLER");
    tracker.mediaConnected(U, "AGENT", "DIRECT");
    tracker.mediaDisconnected(U, "AGENT");
    expect(timers.pending).toBe(2);
    tracker.callStatus(U, "ENDED"); // a clean hang-up
    expect(timers.pending).toBe(0);
    await settle();
    const before = log.length;
    tracker.socketLeft(U, "AGENT");
    tracker.mediaConnected(U, "AGENT", "RELAY");
    tracker.socketJoined(U, "CALLER", "ENDED");
    timers.advance(GRACE * 3);
    await settle();
    expect(log).toHaveLength(before);
  });

  test("the state is dropped once the last socket of a finished call is gone", async () => {
    const { tracker } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.callStatus(U, "FAILED");
    expect(tracker.tracked(U)).toBe(true);
    tracker.socketLeft(U, "CALLER");
    expect(tracker.tracked(U)).toBe(false);
  });

  test("a stale ONGOING after a final status does not bring the call back", async () => {
    const { tracker, timers, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.callStatus(U, "ENDED");
    tracker.callStatus(U, "ONGOING");
    tracker.socketLeft(U, "CALLER");
    expect(timers.pending).toBe(0);
    await settle();
  });
});

describe("restart recovery", () => {
  test("every restored call gets a grace timer for both sides and both disconnects are recorded", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.restore([{ uuid: U }, { uuid: "CALL-2" }]);
    await settle();
    expect(log.sort()).toEqual([`sigDown:CALL-2:AGENT`, `sigDown:CALL-2:CALLER`, `sigDown:${U}:AGENT`, `sigDown:${U}:CALLER`].sort());
    expect(timers.pending).toBe(4);
  });

  test("a side that reconnects in time is recorded as reconnected; the other one fails the call when the SFU lost its audio too", async () => {
    const { tracker, timers, log, settle } = make({ sfuConnected: false });
    tracker.restore([{ uuid: U }]);
    tracker.socketJoined(U, "AGENT", "ONGOING");
    await settle();
    expect(log).toContain(`sigUp:${U}:AGENT`);
    timers.advance(GRACE);
    await settle();
    expect(log.at(-1)).toBe(`fail:${U}:connection lost: CALLER signaling`);
  });

  test("a restored side whose audio the SFU still hears is given another grace period", async () => {
    const { tracker, timers, log, settle } = make({ sfuConnected: true });
    tracker.restore([{ uuid: U }]);
    timers.advance(GRACE);
    await settle();
    expect(log.some((l) => l.startsWith("fail:"))).toBe(false);
    expect(timers.pending).toBe(2);
  });

  test("a side that connected before restore ran is simply tracked, not failed", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING"); // reconnected before the database answered
    tracker.restore([{ uuid: U }]);
    await settle();
    expect(log).toEqual([`sigDown:${U}:AGENT`]);
    expect(timers.pending).toBe(1);
  });

  test("audio that connected before the restart means the next media_connected is a reconnect", async () => {
    const { tracker, log, settle } = make();
    tracker.restore([{ uuid: U }]);
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.mediaConnected(U, "CALLER", "RELAY");
    await settle();
    expect(log).toContain(`mediaUp:${U}:CALLER:RELAY:true`);
  });
});

describe("order and failures", () => {
  test("a slow write does not reorder the events behind it: the drop is written before the return", async () => {
    const gate = deferred();
    let first = true;
    const { tracker, log, settle } = make({
      fail: async (name) => {
        if (name === "sigDown" && first) {
          first = false;
          await gate.promise;
        }
      },
    });
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.socketLeft(U, "CALLER");
    tracker.socketJoined(U, "CALLER", "ONGOING");
    await Promise.resolve();
    expect(log).toEqual([]); // the first write is still running; the second waits behind it
    gate.resolve();
    await settle();
    expect(log).toEqual([`sigDown:${U}:CALLER`, `sigUp:${U}:CALLER`]);
  });

  test("a write that fails is tried again and the events behind it are not lost", async () => {
    let failures = 2;
    const { tracker, log, settle } = make({
      fail: (name) => {
        if (name === "mediaUp" && failures-- > 0) throw new Error("ORA-03113");
      },
    });
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.mediaConnected(U, "CALLER", "DIRECT");
    tracker.mediaDisconnected(U, "CALLER");
    await settle();
    expect(log).toEqual([`mediaUp:${U}:CALLER:DIRECT:false`, `mediaDown:${U}:CALLER`]);
  });

  test("a write that keeps failing is given up (logged), and the next event still runs", async () => {
    const { tracker, log, settle } = make({
      fail: (name) => {
        if (name === "mediaUp") throw new Error("down");
      },
    });
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.mediaConnected(U, "CALLER", "DIRECT");
    tracker.mediaDisconnected(U, "CALLER");
    await settle();
    expect(log).toEqual([`mediaDown:${U}:CALLER`]);
  });

  test("the grace timer does not wait for a slow write", async () => {
    const gate = deferred();
    const { tracker, timers, log, settle } = make({ fail: (name) => (name === "sigDown" ? gate.promise : undefined) });
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.socketLeft(U, "CALLER");
    expect(timers.pending).toBe(1); // armed at once, not after the write
    gate.resolve();
    await settle();
    expect(log).toEqual([`sigDown:${U}:CALLER`]);
  });

  test("a side whose events never reach the SFU check but fail() keeps failing does not crash the tracker", async () => {
    const { tracker, timers, settle } = make({ fail: (name) => (name === "fail" ? Promise.reject(new Error("db down")) : undefined) });
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.socketLeft(U, "CALLER");
    timers.advance(GRACE);
    await settle();
    expect(tracker.tracked(U)).toBe(true);
  });
});

describe("peer state for the other side's screen", () => {
  test("every change of a side is reported once", async () => {
    const { tracker, changes, settle } = make();
    tracker.socketJoined(U, "AGENT", "ONGOING");
    tracker.mediaConnected(U, "AGENT", "DIRECT");
    tracker.mediaDisconnected(U, "AGENT");
    tracker.socketLeft(U, "AGENT");
    tracker.socketJoined(U, "AGENT", "ONGOING");
    await settle();
    expect(changes.map((c) => `${c.role}:${c.signaling}:${c.media}`)).toEqual([
      "AGENT:CONNECTED:UNKNOWN",
      "AGENT:CONNECTED:CONNECTED",
      "AGENT:CONNECTED:DISCONNECTED",
      "AGENT:DISCONNECTED:DISCONNECTED",
      "AGENT:CONNECTED:DISCONNECTED",
    ]);
    expect(changes.every((c) => c.uuid === U)).toBe(true);
  });
});

describe("close", () => {
  test("clears every timer and records nothing afterwards (shutdown drops sockets on purpose)", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.socketLeft(U, "CALLER");
    await settle();
    tracker.close();
    expect(timers.pending).toBe(0);
    tracker.socketJoined(U, "AGENT", "ONGOING");
    tracker.socketLeft(U, "AGENT");
    timers.advance(GRACE * 2);
    await settle();
    expect(log).toEqual([`sigDown:${U}:CALLER`]);
  });
});

describe("release: sockets the server takes away because their holder left the call", () => {
  test("a side without sockets left is forgotten: nothing is recorded when the call becomes ONGOING", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "AGENT", "RINGING");
    tracker.release(U, "AGENT", 1);
    expect(tracker.hasSide(U, "AGENT")).toBe(false);
    tracker.callStatus(U, "ONGOING");
    timers.advance(GRACE * 2);
    await settle();
    expect(log).toEqual([]);
  });

  test("a socket that had already dropped while waiting is forgotten too", async () => {
    const { tracker, timers, log, settle } = make();
    tracker.socketJoined(U, "AGENT", "RINGING");
    tracker.socketLeft(U, "AGENT");
    tracker.release(U, "AGENT", 0);
    tracker.callStatus(U, "ONGOING");
    timers.advance(GRACE * 2);
    await settle();
    expect(log).toEqual([]);
  });

  test("sockets that stay keep the side, and the last of them dropping still counts; the other side is untouched", async () => {
    const { tracker, log, settle } = make();
    tracker.socketJoined(U, "CALLER", "ONGOING");
    tracker.socketJoined(U, "AGENT", "ONGOING");
    tracker.socketJoined(U, "AGENT", "ONGOING");
    tracker.release(U, "AGENT", 1);
    await settle();
    expect(log).toEqual([]);
    tracker.socketLeft(U, "AGENT");
    await settle();
    expect(log).toEqual([`sigDown:${U}:AGENT`]);
    expect(tracker.peerState(U, "CALLER").signaling).toBe("CONNECTED");
  });
});
