import { afterAll, describe, expect, test } from "bun:test";
import { HttpMediaServerClient } from "../../../src/gateways/media-server/http-media-server.client";
import type { MediaPeer } from "../../../src/gateways/media-server/media-server.client";
import { setupLogger } from "../../../src/shared/logger";
import { API_KEY, OPUS_RTP_PARAMETERS, startTestSfu, stopAllTestSfus } from "../../sfu/helpers";

setupLogger("silent");
afterAll(stopAllTestSfus);

type Sent = { url: string; init: RequestInit };

function clientWith(respond: (sent: Sent) => Response | Promise<Response>, timeoutMs = 1000) {
  const sent: Sent[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const s = { url, init };
    sent.push(s);
    return respond(s);
  }) as unknown as typeof fetch;
  return { sent, client: new HttpMediaServerClient({ baseUrl: "http://sfu.test/", apiKey: "k-1234567890abcdef", timeoutMs }, fetchFn) };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const peer: MediaPeer = { callUuid: "CALL/1", role: "AGENT" };
const errorBody = (code: string, message: string) => ({ error: { code, message } });

const transportBody = {
  id: "t1",
  iceParameters: { usernameFragment: "u", password: "p" },
  iceCandidates: [{ ip: "10.0.0.1", port: 44400 }],
  dtlsParameters: { fingerprints: [] },
};

describe("HttpMediaServerClient requests", () => {
  test("paths, methods, API key and bodies", async () => {
    const { client, sent } = clientWith(({ url }) => {
      if (url.endsWith("/transports")) return json(transportBody, 201);
      if (url.endsWith("/restart-ice")) return json({ iceParameters: { usernameFragment: "u2", password: "p2" } });
      if (url.endsWith("/produce")) return json({ producerId: "p1" }, 201);
      if (url.endsWith("/consume")) return json({ consumer: { id: "c1", producerId: "p1", kind: "audio", rtpParameters: {} } });
      if (url.endsWith("/peers/AGENT")) return json({ connected: true, transports: [] });
      if (url.includes("/rooms/CALL%2F1") && !url.includes("/peers")) return json({ rtpCapabilities: { codecs: [] } }, 201);
      return new Response(null, { status: 204 });
    });

    expect(await client.openRoom("CALL/1")).toEqual({ rtpCapabilities: { codecs: [] }, created: true });
    expect(await client.createTransport(peer, "recv")).toEqual(transportBody);
    await client.connectTransport(peer, "t1", { role: "client" });
    expect(await client.restartIce(peer, "t1")).toEqual({ iceParameters: { usernameFragment: "u2", password: "p2" } });
    expect(await client.produce(peer, "t1", { codecs: [] })).toEqual({ producerId: "p1" });
    expect(await client.consume(peer, "t1", { codecs: [] })).toEqual({ id: "c1", producerId: "p1", kind: "audio", rtpParameters: {} });
    await client.resumeConsumer(peer, "c1");
    await client.holdRoom("CALL/1");
    await client.resumeRoom("CALL/1");
    expect(await client.isPeerConnected(peer)).toBe(true);
    await client.closeRoom("CALL/1");
    await client.ping();

    expect(sent.map((s) => `${s.init.method} ${s.url.replace("http://sfu.test", "")}`)).toEqual([
      "PUT /rooms/CALL%2F1",
      "POST /rooms/CALL%2F1/peers/AGENT/transports",
      "POST /rooms/CALL%2F1/peers/AGENT/transports/t1/connect",
      "POST /rooms/CALL%2F1/peers/AGENT/transports/t1/restart-ice",
      "POST /rooms/CALL%2F1/peers/AGENT/transports/t1/produce",
      "POST /rooms/CALL%2F1/peers/AGENT/transports/t1/consume",
      "POST /rooms/CALL%2F1/peers/AGENT/consumers/c1/resume",
      "POST /rooms/CALL%2F1/hold",
      "DELETE /rooms/CALL%2F1/hold",
      "GET /rooms/CALL%2F1/peers/AGENT",
      "DELETE /rooms/CALL%2F1",
      "GET /health",
    ]);
    for (const s of sent) expect((s.init.headers as Record<string, string>)["X-API-Key"]).toBe("k-1234567890abcdef");
    expect(JSON.parse(sent[1]!.init.body as string)).toEqual({ direction: "recv" });
    expect(JSON.parse(sent[2]!.init.body as string)).toEqual({ dtlsParameters: { role: "client" } });
    expect(JSON.parse(sent[4]!.init.body as string)).toEqual({ rtpParameters: { codecs: [] } });
    expect(JSON.parse(sent[5]!.init.body as string)).toEqual({ rtpCapabilities: { codecs: [] } });
  });

  test("consume answers null while the other side is not producing", async () => {
    const { client } = clientWith(() => json({ consumer: null }));
    expect(await client.consume(peer, "t1", {})).toBeNull();
  });

  test("closeRoom is idempotent and isPeerConnected is false for an unknown room or peer", async () => {
    const { client } = clientWith(() => json(errorBody("NOT_FOUND", "Room not found"), 404));
    await expect(client.closeRoom("gone")).resolves.toBeUndefined();
    expect(await client.isPeerConnected(peer)).toBe(false);
  });
});

describe("HttpMediaServerClient errors", () => {
  test("404, 409 and 400 map to notFound, conflict and badRequest, with the SFU's message", async () => {
    const cases = [
      [404, "NOT_FOUND", "Transport not found"],
      [409, "CONFLICT", "This peer already has a producer"],
      [400, "BAD_REQUEST", "Invalid or unsupported media parameters"],
    ] as const;
    for (const [status, code, message] of cases) {
      const { client } = clientWith(() => json(errorBody(code, message), status));
      await expect(client.produce(peer, "t1", {})).rejects.toMatchObject({ code, status, message });
    }
  });

  test("validation errors without an SFU message still map by status", async () => {
    const { client } = clientWith(() => new Response("<html>nope</html>", { status: 409 }));
    await expect(client.connectTransport(peer, "t1", {})).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("network failure, timeout, 5xx, wrong API key and unexpected bodies are 503 SERVICE_UNAVAILABLE", async () => {
    const down = clientWith(() => {
      throw new TypeError("fetch failed");
    });
    await expect(down.client.openRoom("c1")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", status: 503 });

    const slow = clientWith(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
      20,
    );
    await expect(slow.client.openRoom("c1")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

    for (const status of [500, 502, 503, 401, 403]) {
      const { client } = clientWith(() => json(errorBody("X", "boom"), status));
      await expect(client.openRoom("c1")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", status: 503 });
    }

    const weird = clientWith(() => json({ nothing: true }));
    await expect(weird.client.openRoom("c1")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    await expect(weird.client.createTransport(peer, "send")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    const badConsumer = clientWith(() => json({ consumer: { id: "c1" } }));
    await expect(badConsumer.client.consume(peer, "t1", {})).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    const notJson = clientWith(() => new Response("ok", { status: 200 }));
    await expect(notJson.client.openRoom("c1")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  });

  test("isPeerConnected does not swallow other failures", async () => {
    const { client } = clientWith(() => json({}, 500));
    await expect(client.isPeerConnected(peer)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  });
});

describe("HttpMediaServerClient recording calls", () => {
  test("openRoom reports created from 201 vs 200", async () => {
    const created = clientWith(() => json({ rtpCapabilities: {} }, 201));
    expect((await created.client.openRoom("c1")).created).toBe(true);
    const existing = clientWith(() => json({ rtpCapabilities: {} }, 200));
    expect((await existing.client.openRoom("c1")).created).toBe(false);
  });

  test("startRecording: path, body, 201 = created, 200 = already armed", async () => {
    const first = clientWith(() => json({ startedAt: "2026-12-07T08:00:00.000Z" }, 201));
    expect(await first.client.startRecording("CALL/1", 42)).toEqual({ startedAt: new Date("2026-12-07T08:00:00Z"), created: true });
    expect(first.sent[0]!.init.method).toBe("PUT");
    expect(first.sent[0]!.url).toBe("http://sfu.test/rooms/CALL%2F1/recording");
    expect(JSON.parse(first.sent[0]!.init.body as string)).toEqual({ consentId: 42 });
    expect((first.sent[0]!.init.headers as Record<string, string>)["X-API-Key"]).toBe("k-1234567890abcdef");

    const again = clientWith(() => json({ startedAt: "2026-12-07T08:00:00.000Z" }, 200));
    expect((await again.client.startRecording("c1", 42)).created).toBe(false);
  });

  test("startRecording maps 404, 409 and 503 and rejects a malformed answer", async () => {
    const answer = (status: number, code: string) => clientWith(() => json(errorBody(code, "msg"), status)).client;
    await expect(answer(404, "NOT_FOUND").startRecording("c1", 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(answer(409, "CONFLICT").startRecording("c1", 1)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(answer(503, "SERVICE_UNAVAILABLE").startRecording("c1", 1)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", status: 503 });
    const weird = clientWith(() => json({ startedAt: "yesterday" }, 201)).client;
    await expect(weird.startRecording("c1", 1)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  });

  test("stopRecording is DELETE .../recording, idempotent on 404, 503 on failure", async () => {
    const ok = clientWith(() => new Response(null, { status: 202 }));
    await ok.client.stopRecording("CALL/1");
    expect(`${ok.sent[0]!.init.method} ${ok.sent[0]!.url}`).toBe("DELETE http://sfu.test/rooms/CALL%2F1/recording");
    await clientWith(() => json(errorBody("NOT_FOUND", "no room"), 404)).client.stopRecording("c1");
    await expect(clientWith(() => json({}, 500)).client.stopRecording("c1")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  });
});

describe("HttpMediaServerClient against the real SFU", () => {
  test("open, consume-before-produce is null, produce, consume, resume, close", async () => {
    const sfu = await startTestSfu();
    const client = new HttpMediaServerClient({ baseUrl: sfu.baseUrl, apiKey: API_KEY, timeoutMs: 3000 });
    const caller: MediaPeer = { callUuid: "SIM-CALL-02", role: "CALLER" };
    const agent: MediaPeer = { callUuid: "SIM-CALL-02", role: "AGENT" };

    await client.ping();
    const { rtpCapabilities } = await client.openRoom("SIM-CALL-02");
    await client.openRoom("SIM-CALL-02"); // idempotent
    expect(await client.isPeerConnected(caller)).toBe(false);

    const agentRecv = await client.createTransport(agent, "recv");
    expect(agentRecv.iceCandidates.length).toBeGreaterThan(0);
    expect(await client.consume(agent, agentRecv.id, rtpCapabilities)).toBeNull(); // nobody produces yet

    const callerSend = await client.createTransport(caller, "send");
    const { producerId } = await client.produce(caller, callerSend.id, OPUS_RTP_PARAMETERS);
    const consumer = await client.consume(agent, agentRecv.id, rtpCapabilities);
    expect(consumer).toMatchObject({ producerId, kind: "audio" });
    await client.resumeConsumer(agent, consumer!.id);
    await client.holdRoom("SIM-CALL-02");
    await client.resumeRoom("SIM-CALL-02");
    await expect(client.holdRoom("UNKNOWN")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.resumeRoom("UNKNOWN")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await client.restartIce(agent, agentRecv.id)).iceParameters).toBeObject();

    // Peer isolation shows up as typed errors.
    await expect(client.connectTransport(caller, agentRecv.id, {})).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.produce(caller, callerSend.id, OPUS_RTP_PARAMETERS)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(client.produce(caller, callerSend.id, { codecs: [] })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(client.createTransport({ callUuid: "UNKNOWN", role: "CALLER" }, "send")).rejects.toMatchObject({ code: "NOT_FOUND" });

    await client.closeRoom("SIM-CALL-02");
    await client.closeRoom("SIM-CALL-02");
    expect(await client.isPeerConnected(agent)).toBe(false);
  });

  test("a wrong API key is a deployment fault: 503, not the caller's 401", async () => {
    const sfu = await startTestSfu();
    const client = new HttpMediaServerClient({ baseUrl: sfu.baseUrl, apiKey: "x".repeat(20), timeoutMs: 3000 });
    await expect(client.openRoom("c1")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    await client.ping(); // health is open
  });

  test("an SFU that is down is 503", async () => {
    const client = new HttpMediaServerClient({ baseUrl: "http://127.0.0.1:1", apiKey: API_KEY, timeoutMs: 500 });
    await expect(client.ping()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  });
});
