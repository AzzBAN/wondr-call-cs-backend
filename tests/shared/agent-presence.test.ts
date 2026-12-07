import { describe, expect, test } from "bun:test";
import { makeAgentPresence } from "../../src/shared/agent-presence";

const T0 = new Date("2026-12-02T08:00:00Z");

function make(graceMs = 15_000) {
  let now = T0;
  const presence = makeAgentPresence({ graceMs, clock: () => now });
  return { presence, advance: (ms: number) => void (now = new Date(now.getTime() + ms)) };
}

describe("agent presence", () => {
  test("an agent that never connected is neither connected nor gone (REST-only use)", () => {
    const { presence, advance } = make();
    advance(3_600_000);
    expect(presence.isConnected(1)).toBe(false);
    expect(presence.isGone(1)).toBe(false);
  });

  test("connected while at least one socket is open (several tabs)", () => {
    const { presence } = make();
    presence.connected(1);
    presence.connected(1);
    presence.disconnected(1);
    expect(presence.isConnected(1)).toBe(true);
    presence.disconnected(1);
    expect(presence.isConnected(1)).toBe(false);
  });

  test("gone only after the grace period without any socket", () => {
    const { presence, advance } = make(15_000);
    presence.connected(1);
    presence.disconnected(1);
    expect(presence.isGone(1)).toBe(false);
    advance(15_000);
    expect(presence.isGone(1)).toBe(false); // exactly the grace period: not yet
    advance(1);
    expect(presence.isGone(1)).toBe(true);
  });

  test("coming back before the grace period ends cancels it; an open socket is never gone", () => {
    const { presence, advance } = make(15_000);
    presence.connected(1);
    presence.disconnected(1);
    advance(10_000);
    presence.connected(1);
    advance(60_000);
    expect(presence.isGone(1)).toBe(false);
    presence.disconnected(1);
    advance(10_000);
    expect(presence.isGone(1)).toBe(false); // the grace period counts from the last disconnect
  });

  test("an extra disconnect cannot drive the count below zero", () => {
    const { presence } = make();
    presence.connected(1);
    presence.disconnected(1);
    presence.disconnected(1);
    presence.connected(1);
    expect(presence.isConnected(1)).toBe(true);
    presence.disconnected(1);
    expect(presence.isConnected(1)).toBe(false);
  });

  test("agents are independent", () => {
    const { presence, advance } = make(1_000);
    presence.connected(1);
    presence.connected(2);
    presence.disconnected(1);
    advance(5_000);
    expect(presence.isGone(1)).toBe(true);
    expect(presence.isGone(2)).toBe(false);
  });
});
