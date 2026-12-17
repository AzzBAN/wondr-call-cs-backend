import { afterAll, describe, expect, test } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";
import { detectLanIpv4, loadSfuConfig } from "../../sfu/config";
import { API_KEY, OPUS_RTP_PARAMETERS, startTestSfu, stopAllTestSfus, type TestSfu } from "./helpers";

afterAll(stopAllTestSfus);

type Reply = { status: number; body: any };

function client(sfu: TestSfu) {
  async function call(method: string, path: string, body?: unknown, key: string | null = API_KEY): Promise<Reply> {
    const headers: Record<string, string> = {};
    if (key) headers["X-API-Key"] = key;
    let payload: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = typeof body === "string" ? body : JSON.stringify(body);
    }
    const res = await fetch(sfu.baseUrl + path, { method, headers, body: payload });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }
  const open = async (room: string) => (await call("PUT", `/rooms/${room}`)).body.rtpCapabilities;
  const transport = async (room: string, role: string, direction: "send" | "recv") => {
    const r = await call("POST", `/rooms/${room}/peers/${role}/transports`, { direction });
    expect(r.status).toBe(201);
    return r.body as { id: string };
  };
  const produce = (room: string, role: string, transportId: string, rtpParameters: unknown = OPUS_RTP_PARAMETERS) =>
    call("POST", `/rooms/${room}/peers/${role}/transports/${transportId}/produce`, { rtpParameters });
  const consume = (room: string, role: string, transportId: string, rtpCapabilities: unknown) =>
    call("POST", `/rooms/${room}/peers/${role}/transports/${transportId}/consume`, { rtpCapabilities });
  return { call, open, transport, produce, consume };
}

describe("sfu config", () => {
  const base = { SFU_API_KEY: "0123456789abcdef", SFU_WEBHOOK_KEY: "webhook-key-0123456789" };

  test("SFU_RECORDING_CHANNELS: stereo | mono | blend, empty = stereo, anything else refused", () => {
    for (const v of ["stereo", "mono", "blend"] as const) {
      expect(loadSfuConfig({ ...base, SFU_RECORDING_CHANNELS: v }, () => "10.0.0.5").recording.channels).toBe(v);
    }
    expect(loadSfuConfig({ ...base, SFU_RECORDING_CHANNELS: "" }, () => "10.0.0.5").recording.channels).toBe("stereo");
    for (const bad of ["MONO", "mono ", "left"]) {
      expect(() => loadSfuConfig({ ...base, SFU_RECORDING_CHANNELS: bad }, () => "10.0.0.5")).toThrow(/SFU_RECORDING_CHANNELS/);
    }
  });

  test("defaults, and the announced IP falls back to the detected LAN IPv4", () => {
    expect(loadSfuConfig(base, () => "192.168.1.20")).toEqual({
      nodeEnv: "development",
      host: "127.0.0.1",
      port: 4100,
      apiKey: "0123456789abcdef",
      rtcPort: 44400,
      workers: 1,
      announcedIp: "192.168.1.20",
      listenIp: "192.168.1.20",
      recording: {
        enabled: true,
        dir: "./.recordings",
        ffmpegPath: "ffmpeg",
        maxSec: 7200,
        orphanMs: 120_000,
        channels: "stereo",
        backendUrl: "http://localhost:3000",
        webhookKey: "webhook-key-0123456789",
      },
    });
    expect(loadSfuConfig({ ...base, SFU_ANNOUNCED_IP: "203.0.113.9", SFU_WORKERS: "3", SFU_RTC_PORT: "50000" }, () => null)).toMatchObject({
      announcedIp: "203.0.113.9",
      listenIp: "0.0.0.0",
      workers: 3,
      rtcPort: 50000,
    });
    expect(loadSfuConfig({ ...base, SFU_ANNOUNCED_IP: "" }, () => "10.0.0.5").announcedIp).toBe("10.0.0.5");
  });

  test("recording settings: on by default; a missing or short webhook key never stops the SFU (recording just stays off)", () => {
    expect(loadSfuConfig({ SFU_API_KEY: "0123456789abcdef" }, () => "10.0.0.5").recording).toMatchObject({ enabled: true, webhookKey: null });
    expect(loadSfuConfig({ ...base, SFU_WEBHOOK_KEY: "short" }, () => "10.0.0.5").recording).toMatchObject({ enabled: true, webhookKey: null });
    expect(loadSfuConfig({ ...base, SFU_WEBHOOK_KEY: "" }, () => "10.0.0.5").recording.webhookKey).toBeNull();
    const off = loadSfuConfig({ SFU_API_KEY: "0123456789abcdef", SFU_RECORDING_ENABLED: "false" }, () => "10.0.0.5");
    expect(off.recording).toMatchObject({ enabled: false, webhookKey: null });
    const custom = loadSfuConfig(
      {
        ...base,
        SFU_RECORDING_ENABLED: "1",
        SFU_RECORDING_DIR: "/var/rec",
        SFU_FFMPEG_PATH: "/usr/bin/ffmpeg",
        SFU_RECORDING_MAX_SEC: "60",
        SFU_RECORDING_ORPHAN_MS: "0",
        SFU_RECORDING_CHANNELS: "blend",
        SFU_BACKEND_URL: "http://backend:3000",
      },
      () => "10.0.0.5",
    );
    expect(custom.recording).toEqual({
      enabled: true,
      dir: "/var/rec",
      ffmpegPath: "/usr/bin/ffmpeg",
      maxSec: 60,
      orphanMs: 0,
      channels: "blend",
      backendUrl: "http://backend:3000",
      webhookKey: "webhook-key-0123456789",
    });
    expect(() => loadSfuConfig({ ...base, SFU_RECORDING_ENABLED: "yes" }, () => "10.0.0.5")).toThrow(/SFU_RECORDING_ENABLED/);
    expect(() => loadSfuConfig({ ...base, SFU_BACKEND_URL: "ftp://x" }, () => "10.0.0.5")).toThrow(/SFU_BACKEND_URL/);
    expect(() => loadSfuConfig({ ...base, SFU_RECORDING_MAX_SEC: "0" }, () => "10.0.0.5")).toThrow(/SFU_RECORDING_MAX_SEC/);
  });

  test("refuses a short key, a missing IP, and production without an explicit IP", () => {
    expect(() => loadSfuConfig({ ...base, SFU_API_KEY: "short" }, () => "10.0.0.5")).toThrow(/SFU_API_KEY/);
    expect(() => loadSfuConfig({}, () => "10.0.0.5")).toThrow(/SFU_API_KEY/);
    expect(() => loadSfuConfig(base, () => null)).toThrow(/SFU_ANNOUNCED_IP/);
    expect(() => loadSfuConfig({ ...base, NODE_ENV: "production" }, () => "10.0.0.5")).toThrow(/SFU_ANNOUNCED_IP/);
    expect(() => loadSfuConfig({ ...base, SFU_ANNOUNCED_IP: "1.2.3.4", SFU_RTC_PORT: "65535", SFU_WORKERS: "2" })).toThrow(/65535/);
  });

  test("detectLanIpv4 skips internal and IPv6 interfaces", () => {
    const iface = (address: string, family: "IPv4" | "IPv6", internal: boolean) =>
      ({ address, family, internal, netmask: "", mac: "", cidr: null }) as NetworkInterfaceInfo;
    expect(
      detectLanIpv4({
        lo0: [iface("127.0.0.1", "IPv4", true)],
        en0: [iface("fe80::1", "IPv6", false), iface("192.168.0.7", "IPv4", false)],
      }),
    ).toBe("192.168.0.7");
    expect(detectLanIpv4({ lo0: [iface("127.0.0.1", "IPv4", true)] })).toBeNull();
  });
});

describe("sfu authorisation and input handling", () => {
  test("everything except /health needs the API key", async () => {
    const sfu = await startTestSfu();
    const { call } = client(sfu);
    expect((await call("GET", "/health", undefined, null)).status).toBe(200);
    for (const key of [null, "wrong", API_KEY.slice(0, -1), API_KEY + "x", ""]) {
      expect((await call("GET", "/rooms", undefined, key)).status).toBe(401);
      expect((await call("PUT", "/rooms/c1", undefined, key)).status).toBe(401);
      expect((await call("GET", "/nothing", undefined, key)).status).toBe(401);
    }
    // A rejected call must not have created anything.
    expect((await call("GET", "/rooms")).body).toEqual({ count: 0, rooms: [], held: [] });
    expect((await call("GET", "/nothing")).status).toBe(404);
  });

  test("garbage never crashes the process: every bad request is a 4xx and the SFU keeps serving", async () => {
    const sfu = await startTestSfu();
    const { call, open, transport } = client(sfu);
    await open("c1");
    const send = await transport("c1", "CALLER", "send");
    const recv = await transport("c1", "AGENT", "recv");
    const t = `/rooms/c1/peers/CALLER/transports/${send.id}`;

    const cases: [string, string, unknown, number][] = [
      ["PUT", "/rooms/" + "x".repeat(40), undefined, 400],
      ["PUT", "/rooms/bad%20id", undefined, 400],
      ["PUT", "/rooms/a_b", undefined, 400],
      ["POST", "/rooms/c1/peers/NOBODY/transports", { direction: "send" }, 400],
      ["POST", "/rooms/c1/peers/caller/transports", { direction: "send" }, 400],
      ["POST", "/rooms/c1/peers/CALLER/transports", { direction: "sideways" }, 400],
      ["POST", "/rooms/c1/peers/CALLER/transports", undefined, 400],
      ["POST", "/rooms/c1/peers/CALLER/transports", "{not json", 400],
      ["POST", "/rooms/c1/peers/CALLER/transports", "[]", 400],
      ["POST", "/rooms/c1/peers/CALLER/transports", "null", 400],
      ["POST", `${t}/connect`, { dtlsParameters: "x" }, 400],
      ["POST", `${t}/connect`, { dtlsParameters: {} }, 400],
      ["POST", `${t}/connect`, { dtlsParameters: { role: "boss", fingerprints: [] } }, 400],
      ["POST", `${t}/connect`, { dtlsParameters: { fingerprints: [{ algorithm: "md4", value: "00" }] } }, 400],
      ["POST", `${t}/produce`, { rtpParameters: {} }, 400],
      ["POST", `${t}/produce`, { rtpParameters: { codecs: "opus" } }, 400],
      ["POST", `${t}/produce`, { rtpParameters: { codecs: [{ mimeType: "video/VP8", payloadType: 96, clockRate: 90000 }], encodings: [{}] } }, 400],
      ["POST", `${t}/produce`, { rtpParameters: { codecs: [null], encodings: [] } }, 400],
      ["POST", `/rooms/c1/peers/AGENT/transports/${recv.id}/consume`, { rtpCapabilities: "yes" }, 400],
      ["POST", `/rooms/c1/peers/AGENT/transports/${recv.id}/consume`, {}, 400],
    ];
    for (const [method, path, body, status] of cases) {
      const r = await call(method, path, body);
      expect([method, path.slice(0, 60), r.status]).toEqual([method, path.slice(0, 60), status]);
      expect(r.body.error.code).toBeString();
    }

    // Oversized body
    const big = await call("POST", `${t}/produce`, { rtpParameters: { pad: "x".repeat(200_000) } });
    expect(big.status).toBe(413);

    expect((await call("GET", "/health", undefined, null)).status).toBe(200);
    expect((await call("GET", "/rooms")).body.count).toBe(1);
    // The transports survived all of it.
    const state = await call("GET", "/rooms/c1/peers/CALLER");
    expect(state.body.transports).toHaveLength(1);
  });

  test("error bodies never echo request values", async () => {
    const sfu = await startTestSfu();
    const { call, open, transport } = client(sfu);
    await open("c1");
    const send = await transport("c1", "CALLER", "send");
    const secret = "SECRET-FINGERPRINT-VALUE";
    const r = await call("POST", `/rooms/c1/peers/CALLER/transports/${send.id}/connect`, {
      dtlsParameters: { role: secret, fingerprints: [{ algorithm: "sha-256", value: secret }] },
    });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toContain(secret);
    const v = await call("POST", `/rooms/c1/peers/CALLER/transports`, { direction: secret });
    expect(JSON.stringify(v.body)).not.toContain(secret);
  });
});

describe("rooms", () => {
  test("open is idempotent, Opus only with in-band FEC, close is idempotent, unknown rooms are 404", async () => {
    const sfu = await startTestSfu();
    const { call } = client(sfu);

    const first = await call("PUT", "/rooms/SIM-CALL-01");
    expect(first.status).toBe(201);
    const codecs = first.body.rtpCapabilities.codecs as { mimeType: string; parameters?: Record<string, unknown> }[];
    expect(codecs.map((c) => c.mimeType.toLowerCase())).toEqual(["audio/opus"]);
    expect(codecs[0]!.parameters).toMatchObject({ useinbandfec: 1 });

    const second = await call("PUT", "/rooms/SIM-CALL-01");
    expect(second.status).toBe(200);
    expect(second.body.rtpCapabilities).toEqual(first.body.rtpCapabilities);
    expect((await call("GET", "/rooms")).body).toEqual({ count: 1, rooms: ["SIM-CALL-01"], held: [] });

    expect((await call("DELETE", "/rooms/SIM-CALL-01")).status).toBe(204);
    expect((await call("DELETE", "/rooms/SIM-CALL-01")).status).toBe(204);
    expect((await call("DELETE", "/rooms/NEVER-EXISTED")).status).toBe(204);
    expect((await call("GET", "/rooms")).body.count).toBe(0);

    for (const [method, path, body] of [
      ["GET", "/rooms/SIM-CALL-01/peers/CALLER", undefined],
      ["POST", "/rooms/SIM-CALL-01/peers/CALLER/transports", { direction: "send" }],
      ["POST", "/rooms/SIM-CALL-01/peers/CALLER/transports/x/connect", { dtlsParameters: {} }],
      ["POST", "/rooms/SIM-CALL-01/peers/CALLER/transports/x/restart-ice", undefined],
      ["POST", "/rooms/SIM-CALL-01/peers/CALLER/transports/x/produce", { rtpParameters: {} }],
      ["POST", "/rooms/SIM-CALL-01/peers/CALLER/transports/x/consume", { rtpCapabilities: {} }],
      ["POST", "/rooms/SIM-CALL-01/peers/CALLER/consumers/x/resume", undefined],
    ] as const) {
      expect([method, path, (await call(method, path, body)).status]).toEqual([method, path, 404]);
    }
  });

  test("concurrent opens of one call create exactly one room, and the same router", async () => {
    const sfu = await startTestSfu({ workers: 2 });
    const { call } = client(sfu);
    const replies = await Promise.all(Array.from({ length: 25 }, () => call("PUT", "/rooms/RACE")));
    expect(replies.filter((r) => r.status === 201)).toHaveLength(1);
    expect(replies.filter((r) => r.status === 200)).toHaveLength(24);
    expect(sfu.media.listRooms()).toEqual(["RACE"]);
    expect(sfu.media.roomCounts().reduce((a, b) => a + b, 0)).toBe(1);
    const caps = replies.map((r) => JSON.stringify(r.body.rtpCapabilities));
    expect(new Set(caps).size).toBe(1);

    // Concurrent opens of different calls spread over the workers.
    await Promise.all(Array.from({ length: 6 }, (_, i) => call("PUT", `/rooms/SPREAD-${i}`)));
    expect(sfu.media.roomCounts().sort()).toEqual([3, 4]);
  });

  test("closing a room closes its transports, and a close racing an open leaves no room behind", async () => {
    const sfu = await startTestSfu();
    const { call, open, transport } = client(sfu);
    await open("c1");
    const t = await transport("c1", "CALLER", "send");
    await call("DELETE", "/rooms/c1");
    expect((await call("POST", `/rooms/c1/peers/CALLER/transports/${t.id}/restart-ice`)).status).toBe(404);
    // Re-opening gives a clean room: the old transport id is unknown.
    await open("c1");
    expect((await call("POST", `/rooms/c1/peers/CALLER/transports/${t.id}/restart-ice`)).status).toBe(404);
    expect((await call("GET", "/rooms/c1/peers/CALLER")).body).toEqual({ connected: false, held: false, consumerPaused: null, transports: [] });

    await Promise.all([call("PUT", "/rooms/c2"), call("DELETE", "/rooms/c2")]);
    const left = (await call("GET", "/rooms")).body.rooms as string[];
    expect(left.includes("c2")).toBe(sfu.media.listRooms().includes("c2"));
  });
});

describe("transports, peers and producers", () => {
  test("a new transport replaces the old one of the same direction, with its producer", async () => {
    const sfu = await startTestSfu();
    const { call, open, transport, produce } = client(sfu);
    await open("c1");
    const first = await transport("c1", "CALLER", "send");
    expect((await produce("c1", "CALLER", first.id)).status).toBe(201);
    expect((await produce("c1", "CALLER", first.id)).status).toBe(409); // one producer per peer

    const second = await transport("c1", "CALLER", "send");
    expect(second.id).not.toBe(first.id);
    const state = await call("GET", "/rooms/c1/peers/CALLER");
    expect(state.body.transports.map((t: { direction: string }) => t.direction)).toEqual(["send"]);
    // Old transport is gone; the old producer went with it, so producing on the new one works.
    expect((await call("POST", `/rooms/c1/peers/CALLER/transports/${first.id}/restart-ice`)).status).toBe(404);
    expect((await produce("c1", "CALLER", second.id)).status).toBe(201);

    // The other direction is independent.
    const recv = await transport("c1", "CALLER", "recv");
    const state2 = await call("GET", "/rooms/c1/peers/CALLER");
    expect(state2.body.transports.map((t: { direction: string }) => t.direction).sort()).toEqual(["recv", "send"]);
    expect((await call("POST", `/rooms/c1/peers/CALLER/transports/${second.id}/restart-ice`)).status).toBe(200);
    expect(recv.id).not.toBe(second.id);
  });

  test("transport params, restart-ice and the peer view have the documented shape", async () => {
    const sfu = await startTestSfu();
    const { call, open } = client(sfu);
    await open("c1");
    const created = await call("POST", "/rooms/c1/peers/AGENT/transports", { direction: "recv" });
    expect(created.status).toBe(201);
    const transportId = created.body.id as string; // read first: bun's toMatchObject rewrites matched fields
    expect(structuredClone(created.body)).toMatchObject({
      id: expect.any(String),
      iceParameters: { usernameFragment: expect.any(String), password: expect.any(String) },
      dtlsParameters: { fingerprints: expect.any(Array) },
    });
    expect(created.body.iceCandidates.length).toBeGreaterThan(0);
    expect(created.body.iceCandidates.map((c: { ip: string }) => c.ip)).toEqual(["127.0.0.1", "127.0.0.1"]);
    expect(created.body.iceCandidates.map((c: { protocol: string }) => c.protocol).sort()).toEqual(["tcp", "udp"]);

    const restarted = await call("POST", `/rooms/c1/peers/AGENT/transports/${transportId}/restart-ice`);
    expect(restarted.body.iceParameters.usernameFragment).not.toBe(created.body.iceParameters.usernameFragment);

    const state = await call("GET", "/rooms/c1/peers/AGENT");
    expect(state.body).toEqual({
      connected: false,
      held: false,
      consumerPaused: null,
      transports: [{ direction: "recv", iceState: "new", dtlsState: "new", bytesReceived: 0, bytesSent: 0 }],
    });

    expect((await call("GET", "/rooms/c1/peers/CALLER")).body).toEqual({ connected: false, held: false, consumerPaused: null, transports: [] });
  });

  test("peer isolation: another peer's or another room's transport and consumer ids are 404", async () => {
    const sfu = await startTestSfu();
    const { call, open, transport, produce, consume } = client(sfu);
    const caps = await open("c1");
    await open("c2");
    const callerSend = await transport("c1", "CALLER", "send");
    const agentSend = await transport("c1", "AGENT", "send");
    const agentRecv = await transport("c1", "AGENT", "recv");
    const otherRoomSend = await transport("c2", "CALLER", "send");
    await produce("c1", "CALLER", callerSend.id);
    const consumed = await consume("c1", "AGENT", agentRecv.id, caps);
    expect(consumed.body.consumer).not.toBeNull();

    const foreign = [
      `/rooms/c1/peers/AGENT/transports/${callerSend.id}`, // other peer
      `/rooms/c1/peers/CALLER/transports/${agentSend.id}`,
      `/rooms/c1/peers/CALLER/transports/${otherRoomSend.id}`, // other room
      `/rooms/c2/peers/CALLER/transports/${callerSend.id}`,
    ];
    for (const base of foreign) {
      expect([base, (await call("POST", `${base}/connect`, { dtlsParameters: {} })).status]).toEqual([base, 404]);
      expect([base, (await call("POST", `${base}/restart-ice`)).status]).toEqual([base, 404]);
      expect([base, (await call("POST", `${base}/produce`, { rtpParameters: OPUS_RTP_PARAMETERS })).status]).toEqual([base, 404]);
      expect([base, (await call("POST", `${base}/consume`, { rtpCapabilities: caps })).status]).toEqual([base, 404]);
    }
    // A consumer of the AGENT cannot be resumed by the CALLER, or from another room.
    const id = consumed.body.consumer.id;
    expect((await call("POST", `/rooms/c1/peers/CALLER/consumers/${id}/resume`)).status).toBe(404);
    expect((await call("POST", `/rooms/c2/peers/AGENT/consumers/${id}/resume`)).status).toBe(404);
    expect((await call("POST", `/rooms/c1/peers/AGENT/consumers/${id}/resume`)).status).toBe(204);
    // And nothing above disturbed the peer's own transports.
    expect((await call("GET", "/rooms/c1/peers/CALLER")).body.transports).toHaveLength(1);
    expect((await call("GET", "/rooms/c1/peers/AGENT")).body.transports).toHaveLength(2);
  });

  test("produce only on the send transport, once per peer; a failed produce does not block a later valid one", async () => {
    const sfu = await startTestSfu();
    const { open, transport, produce } = client(sfu);
    await open("c1");
    const send = await transport("c1", "CALLER", "send");
    const recv = await transport("c1", "CALLER", "recv");
    expect((await produce("c1", "CALLER", recv.id)).status).toBe(409);
    expect((await produce("c1", "CALLER", send.id, { codecs: [], encodings: [] })).status).toBe(400);
    expect((await produce("c1", "CALLER", send.id)).status).toBe(201);
    expect((await produce("c1", "CALLER", send.id)).status).toBe(409);
  });

  test("concurrent produce on one peer yields exactly one producer", async () => {
    const sfu = await startTestSfu();
    const { open, transport, produce } = client(sfu);
    await open("c1");
    const send = await transport("c1", "CALLER", "send");
    const replies = await Promise.all(Array.from({ length: 8 }, () => produce("c1", "CALLER", send.id)));
    expect(replies.filter((r) => r.status === 201)).toHaveLength(1);
    expect(replies.filter((r) => r.status === 409)).toHaveLength(7);
  });

  test("concurrent transport creation leaves one transport per direction (none leaked)", async () => {
    const sfu = await startTestSfu();
    const { call, open } = client(sfu);
    await open("c1");
    await Promise.all(Array.from({ length: 10 }, () => call("POST", "/rooms/c1/peers/CALLER/transports", { direction: "send" })));
    expect((await call("GET", "/rooms/c1/peers/CALLER")).body.transports).toHaveLength(1);
  });

  test("connect twice is a conflict; a rejected connect can be retried", async () => {
    const sfu = await startTestSfu();
    const { call, open, transport } = client(sfu);
    await open("c1");
    const send = await transport("c1", "CALLER", "send");
    const path = `/rooms/c1/peers/CALLER/transports/${send.id}/connect`;
    expect((await call("POST", path, { dtlsParameters: { role: "boss", fingerprints: [] } })).status).toBe(400);
    const valid = {
      dtlsParameters: { role: "client", fingerprints: [{ algorithm: "sha-256", value: "AA:".repeat(31) + "AA" }] },
    };
    expect((await call("POST", path, valid)).status).toBe(204);
    expect((await call("POST", path, valid)).status).toBe(409);
  });
});

describe("consume", () => {
  test("null until the other peer produces, then paused consumer params; only the other peer's producer", async () => {
    const sfu = await startTestSfu();
    const { call, open, transport, produce, consume } = client(sfu);
    const caps = await open("c1");
    const agentRecv = await transport("c1", "AGENT", "recv");
    const callerSend = await transport("c1", "CALLER", "send");
    const callerRecv = await transport("c1", "CALLER", "recv");

    expect((await consume("c1", "AGENT", agentRecv.id, caps)).body).toEqual({ consumer: null });
    await produce("c1", "CALLER", callerSend.id);
    // The caller's own producer is not consumable by the caller.
    expect((await consume("c1", "CALLER", callerRecv.id, caps)).body).toEqual({ consumer: null });
    // On the send transport: wrong direction.
    expect((await consume("c1", "AGENT", (await transport("c1", "AGENT", "send")).id, caps)).status).toBe(409);

    const r = await consume("c1", "AGENT", agentRecv.id, caps);
    expect(r.status).toBe(200);
    expect(r.body.consumer).toMatchObject({ kind: "audio", rtpParameters: { codecs: [{ mimeType: "audio/opus" }] } });
    expect(r.body.consumer.producerId).toBeString();
    expect((await call("POST", `/rooms/c1/peers/AGENT/consumers/${r.body.consumer.id}/resume`)).status).toBe(204);

    // Asking again replaces the consumer instead of piling up.
    const again = await consume("c1", "AGENT", agentRecv.id, caps);
    expect(again.body.consumer.id).not.toBe(r.body.consumer.id);
    expect((await call("POST", `/rooms/c1/peers/AGENT/consumers/${r.body.consumer.id}/resume`)).status).toBe(404);
  });

  test("capabilities that cannot consume are a 409; replacing the producer's transport ends the consumption", async () => {
    const sfu = await startTestSfu();
    const { call, open, transport, produce, consume } = client(sfu);
    const caps = await open("c1");
    const send = await transport("c1", "CALLER", "send");
    const recv = await transport("c1", "AGENT", "recv");
    await produce("c1", "CALLER", send.id);
    expect((await consume("c1", "AGENT", recv.id, { codecs: [], headerExtensions: [] })).status).toBe(409);
    const consumed = await consume("c1", "AGENT", recv.id, caps);
    expect(consumed.body.consumer).not.toBeNull();

    await transport("c1", "CALLER", "send"); // renew: the old producer closes, the consumer with it
    expect((await call("POST", `/rooms/c1/peers/AGENT/consumers/${consumed.body.consumer.id}/resume`)).status).toBe(404);
    expect((await consume("c1", "AGENT", recv.id, caps)).body).toEqual({ consumer: null });
  });
});

describe("idle rooms", () => {
  test("rooms without a connected transport are closed after the idle time; younger ones stay", async () => {
    let now = 1_000_000;
    const sfu = await startTestSfu({ roomIdleMs: 10 * 60_000, clock: () => now });
    const { call, open, transport } = client(sfu);
    await open("old");
    await transport("old", "CALLER", "send");
    now += 6 * 60_000;
    await open("young");
    expect(await sfu.media.sweep()).toEqual([]);
    now += 5 * 60_000; // old: 11 min, young: 5 min
    expect(await sfu.media.sweep()).toEqual(["old"]);
    expect((await call("GET", "/rooms")).body.rooms).toEqual(["young"]);
    expect((await call("GET", "/rooms/old/peers/CALLER")).status).toBe(404);
    now += 6 * 60_000;
    expect(await sfu.media.sweep()).toEqual(["young"]);
  });

  test("the sweep runs on its own timer and stops with the server", async () => {
    const sfu = await startTestSfu({ roomIdleMs: 30, sweepIntervalMs: 15 });
    const { call, open } = client(sfu);
    await open("c1");
    const deadline = Date.now() + 2000;
    while ((await call("GET", "/rooms")).body.count > 0 && Date.now() < deadline) await Bun.sleep(10);
    expect((await call("GET", "/rooms")).body.count).toBe(0);
  });
});

describe("worker death", () => {
  test("a dead worker drops only its rooms, the process stays up and a replacement takes new rooms", async () => {
    const sfu = await startTestSfu({ workers: 2, workerRestartDelayMs: 20 });
    const { call, open } = client(sfu);
    await open("a");
    await open("b");
    expect(sfu.media.roomCounts()).toEqual([1, 1]);
    const [pid0] = sfu.media.workerPids();
    expect(pid0).toBeNumber();
    process.kill(pid0!, "SIGKILL");

    const deadline = Date.now() + 5000;
    while (sfu.media.workerStatus().alive < 2 || sfu.media.workerPids()[0] === pid0) {
      if (Date.now() > deadline) throw new Error("worker was not replaced");
      await Bun.sleep(20);
    }
    expect(sfu.media.workerPids()[0]).not.toBe(pid0);
    // One of the two rooms lived on the dead worker and is gone; the other is untouched.
    expect((await call("GET", "/rooms")).body.count).toBe(1);
    expect((await call("GET", "/health", undefined, null)).body.workers).toEqual({ alive: 2, total: 2 });

    // The replacement listens again and takes a full call.
    const results = await Promise.all(["n1", "n2", "n3"].map((id) => call("PUT", `/rooms/${id}`)));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    const t = await call("POST", "/rooms/n1/peers/CALLER/transports", { direction: "send" });
    expect(t.status).toBe(201);
    expect(sfu.media.roomCounts().every((n) => n > 0)).toBe(true);
  });

  test("with every worker dead, opens fail with 503 and /health says degraded, then everything recovers", async () => {
    const sfu = await startTestSfu({ workers: 1, workerRestartDelayMs: 150 });
    const { call, open } = client(sfu);
    await open("a");
    const [pid] = sfu.media.workerPids();
    process.kill(pid!, "SIGKILL");
    const deadline = Date.now() + 3000;
    while (sfu.media.workerStatus().alive > 0 && Date.now() < deadline) await Bun.sleep(5);
    expect(sfu.media.workerStatus().alive).toBe(0);
    const down = await call("PUT", "/rooms/b");
    expect(down.status).toBe(503);
    expect(down.body.error.code).toBe("SERVICE_UNAVAILABLE");
    const health = await call("GET", "/health", undefined, null);
    expect(health.status).toBe(503);
    expect((await call("GET", "/rooms/a/peers/CALLER")).status).toBe(404);

    const deadline2 = Date.now() + 5000;
    while (sfu.media.workerStatus().alive === 0 && Date.now() < deadline2) await Bun.sleep(20);
    expect((await call("PUT", "/rooms/b")).status).toBe(201);
  });
});

describe("shutdown", () => {
  test("close() releases every room and worker, is idempotent, and later calls fail cleanly", async () => {
    const sfu = await startTestSfu({ workers: 2 });
    const { call, open, transport } = client(sfu);
    await open("a");
    await transport("a", "CALLER", "send");
    const pids = sfu.media.workerPids();
    await sfu.media.close();
    await sfu.media.close();
    expect(sfu.media.listRooms()).toEqual([]);
    expect(sfu.media.workerStatus().alive).toBe(0);
    expect((await call("PUT", "/rooms/b")).status).toBe(503);
    await Bun.sleep(100);
    for (const pid of pids) {
      expect(() => process.kill(pid!, 0)).toThrow(); // worker process is gone
    }
  });
});

describe("room hold", () => {
  test("hold pauses both consumers, blocks resumeConsumer while held, and resume reopens only consumers clients resumed", async () => {
    const sfu = await startTestSfu();
    const { call, open, transport, produce, consume } = client(sfu);

    expect((await call("POST", "/rooms/NOPE/hold")).status).toBe(404);
    expect((await call("DELETE", "/rooms/NOPE/hold")).status).toBe(404);

    const caps = await open("hold-1");
    const callerSend = await transport("hold-1", "CALLER", "send");
    const callerRecv = await transport("hold-1", "CALLER", "recv");
    const agentSend = await transport("hold-1", "AGENT", "send");
    const agentRecv = await transport("hold-1", "AGENT", "recv");

    expect((await produce("hold-1", "CALLER", callerSend.id)).status).toBe(201);
    expect((await produce("hold-1", "AGENT", agentSend.id)).status).toBe(201);

    const callerC = (await consume("hold-1", "CALLER", callerRecv.id, caps)).body.consumer;
    const agentC = (await consume("hold-1", "AGENT", agentRecv.id, caps)).body.consumer;
    expect((await call("POST", `/rooms/hold-1/peers/CALLER/consumers/${callerC.id}/resume`)).status).toBe(204);
    expect((await call("POST", `/rooms/hold-1/peers/AGENT/consumers/${agentC.id}/resume`)).status).toBe(204);

    expect((await call("GET", "/rooms/hold-1/peers/CALLER")).body).toMatchObject({ held: false, consumerPaused: false });
    expect((await call("GET", "/rooms/hold-1/peers/AGENT")).body).toMatchObject({ held: false, consumerPaused: false });

    // Hold pauses both consumers and shows in GET /rooms and GET /peers/:role; idempotent.
    expect((await call("POST", "/rooms/hold-1/hold")).status).toBe(204);
    expect((await call("POST", "/rooms/hold-1/hold")).status).toBe(204);
    expect((await call("GET", "/rooms")).body).toEqual({ count: 1, rooms: ["hold-1"], held: ["hold-1"] });
    expect((await call("GET", "/rooms/hold-1/peers/CALLER")).body).toMatchObject({ held: true, consumerPaused: true });
    expect((await call("GET", "/rooms/hold-1/peers/AGENT")).body).toMatchObject({ held: true, consumerPaused: true });

    // Reconnect while held: caller recreates recv transport, consumes, and calls resumeConsumer -> must stay paused.
    const callerRecv2 = await transport("hold-1", "CALLER", "recv");
    const callerC2 = (await consume("hold-1", "CALLER", callerRecv2.id, caps)).body.consumer;
    expect((await call("POST", `/rooms/hold-1/peers/CALLER/consumers/${callerC2.id}/resume`)).status).toBe(204);
    expect((await call("GET", "/rooms/hold-1/peers/CALLER")).body).toMatchObject({ held: true, consumerPaused: true });

    // Agent reconnects and consumes WITHOUT calling resumeConsumer -> stays paused even after resumeRoom.
    const agentRecv2 = await transport("hold-1", "AGENT", "recv");
    await consume("hold-1", "AGENT", agentRecv2.id, caps);
    expect((await call("GET", "/rooms/hold-1/peers/AGENT")).body).toMatchObject({ held: true, consumerPaused: true });

    // Resume reopens caller (who wanted resume) and leaves agent paused (never asked to resume).
    expect((await call("DELETE", "/rooms/hold-1/hold")).status).toBe(204);
    expect((await call("DELETE", "/rooms/hold-1/hold")).status).toBe(204);
    expect((await call("GET", "/rooms")).body).toEqual({ count: 1, rooms: ["hold-1"], held: [] });
    expect((await call("GET", "/rooms/hold-1/peers/CALLER")).body).toMatchObject({ held: false, consumerPaused: false });
    expect((await call("GET", "/rooms/hold-1/peers/AGENT")).body).toMatchObject({ held: false, consumerPaused: true });
  });
});

