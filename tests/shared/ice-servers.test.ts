import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { deviceTurnUser, makeIceServers } from "../../src/shared/ice-servers";

const NOW = new Date("2026-12-07T08:00:00Z");
const SECRET = "turn-secret-turn-secret-turn-secret-0";
const URLS = ["turn:turn.example.id:3478?transport=udp", "turns:turn.example.id:443?transport=tcp"];
const make = () => makeIceServers({ secret: SECRET, urls: URLS, ttlSec: 3600, clock: () => NOW });

describe("makeIceServers", () => {
  test("username is <expiryUnix>:<userId> and the credential is base64(HMAC-SHA1(secret, username))", () => {
    const { iceServers, iceExpiresAt } = make().issue("staff-7");
    const expiry = Math.floor(NOW.getTime() / 1000) + 3600;
    const [server] = iceServers;
    expect(iceServers).toHaveLength(1);
    expect(server!.urls).toEqual(URLS);
    expect(server!.username).toBe(`${expiry}:staff-7`);
    expect(server!.credential).toBe(createHmac("sha1", SECRET).update(`${expiry}:staff-7`).digest("base64"));
    expect(iceExpiresAt).toEqual(new Date(expiry * 1000));
  });

  test("a different user gets a different credential", () => {
    const ice = make();
    expect(ice.issue("staff-1").iceServers[0]!.credential).not.toBe(ice.issue("staff-2").iceServers[0]!.credential);
  });

  test("the secret never appears in what is returned", () => {
    expect(JSON.stringify(make().issue("staff-1"))).not.toContain(SECRET);
  });

  test("rejects a user id that would break the username", () => {
    expect(() => make().issue("a:b")).toThrow();
    expect(() => make().issue("")).toThrow();
  });
});

describe("deviceTurnUser", () => {
  test("is a hash: no raw device id, stable, different per device", () => {
    const a = deviceTurnUser("device-abc-123");
    expect(a).toMatch(/^device-[0-9a-f]{16}$/);
    expect(a).not.toContain("abc");
    expect(deviceTurnUser("device-abc-123")).toBe(a);
    expect(deviceTurnUser("device-abc-124")).not.toBe(a);
  });
});
