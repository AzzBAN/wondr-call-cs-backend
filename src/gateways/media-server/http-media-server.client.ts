import { z } from "zod";
import { AppError, badRequest, conflict, notFound } from "../../shared/app-error";
import { logger } from "../../shared/logger";
import type { ConsumerParams, MediaPeer, MediaServerClient, TransportParams } from "./media-server.client";

export type HttpMediaServerConfig = {
  baseUrl: string;
  /** Sent as X-API-Key. */
  apiKey: string;
  timeoutMs: number;
};

// Wire format of the SFU control API. Validated here so nothing unexpected leaks in.
const JsonObject = z.record(z.string(), z.unknown());

const RoomResponse = z.object({ rtpCapabilities: JsonObject });

const TransportResponse = z.object({
  id: z.string().min(1),
  iceParameters: JsonObject,
  iceCandidates: z.array(JsonObject),
  dtlsParameters: JsonObject,
});

const IceResponse = z.object({ iceParameters: JsonObject });
const ProduceResponse = z.object({ producerId: z.string().min(1) });
const ConsumeResponse = z.object({
  consumer: z
    .object({
      id: z.string().min(1),
      producerId: z.string().min(1),
      kind: z.literal("audio"),
      rtpParameters: JsonObject,
    })
    .nullable(),
});
const PeerResponse = z.object({ connected: z.boolean() });
const Empty = z.unknown();

/** MediaServerClient over HTTP to the SFU's control API. */
export class HttpMediaServerClient implements MediaServerClient {
  private readonly baseUrl: string;

  constructor(
    private readonly cfg: HttpMediaServerConfig,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
  }

  async openRoom(callUuid: string): Promise<{ rtpCapabilities: unknown }> {
    const body = await this.request("PUT", this.room(callUuid), RoomResponse);
    return { rtpCapabilities: body.rtpCapabilities };
  }

  async closeRoom(callUuid: string): Promise<void> {
    await this.request("DELETE", this.room(callUuid), Empty, undefined, [404]);
  }

  async createTransport(peer: MediaPeer, direction: "send" | "recv"): Promise<TransportParams> {
    return this.request("POST", `${this.peer(peer)}/transports`, TransportResponse, { direction });
  }

  async connectTransport(peer: MediaPeer, transportId: string, dtlsParameters: unknown): Promise<void> {
    await this.request("POST", `${this.transport(peer, transportId)}/connect`, Empty, { dtlsParameters });
  }

  async restartIce(peer: MediaPeer, transportId: string): Promise<{ iceParameters: unknown }> {
    const body = await this.request("POST", `${this.transport(peer, transportId)}/restart-ice`, IceResponse, {});
    return { iceParameters: body.iceParameters };
  }

  async produce(peer: MediaPeer, transportId: string, rtpParameters: unknown): Promise<{ producerId: string }> {
    return this.request("POST", `${this.transport(peer, transportId)}/produce`, ProduceResponse, { rtpParameters });
  }

  async consume(peer: MediaPeer, transportId: string, rtpCapabilities: unknown): Promise<ConsumerParams | null> {
    const body = await this.request("POST", `${this.transport(peer, transportId)}/consume`, ConsumeResponse, {
      rtpCapabilities,
    });
    return body.consumer;
  }

  async resumeConsumer(peer: MediaPeer, consumerId: string): Promise<void> {
    await this.request("POST", `${this.peer(peer)}/consumers/${encodeURIComponent(consumerId)}/resume`, Empty, {});
  }

  async isPeerConnected(peer: MediaPeer): Promise<boolean> {
    try {
      const body = await this.request("GET", this.peer(peer), PeerResponse);
      return body.connected;
    } catch (err) {
      if (err instanceof AppError && err.code === "NOT_FOUND") return false;
      throw err;
    }
  }

  async ping(): Promise<void> {
    await this.request("GET", "/health", Empty);
  }

  private room(callUuid: string): string {
    return `/rooms/${encodeURIComponent(callUuid)}`;
  }

  private peer(peer: MediaPeer): string {
    return `${this.room(peer.callUuid)}/peers/${peer.role}`;
  }

  private transport(peer: MediaPeer, transportId: string): string {
    return `${this.peer(peer)}/transports/${encodeURIComponent(transportId)}`;
  }

  /**
   * One JSON request. Bodies hold DTLS fingerprints and RTP parameters, so neither request nor
   * response bodies are logged; only method, path and status.
   */
  private async request<S extends z.ZodType>(
    method: "GET" | "PUT" | "POST" | "DELETE",
    path: string,
    schema: S,
    body?: unknown,
    acceptedStatuses: number[] = [],
  ): Promise<z.infer<S>> {
    const headers: Record<string, string> = { Accept: "application/json", "X-API-Key": this.cfg.apiKey };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let res: Response;
    try {
      res = await this.fetchFn(this.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
    } catch (err) {
      logger.warn(`Media server ${method} ${path} failed: ${err instanceof Error ? err.name : "error"}`);
      throw unavailable("Media server is unavailable", err);
    }

    if (!res.ok) {
      if (acceptedStatuses.includes(res.status)) return undefined as z.infer<S>; // closing an unknown room is fine
      const message = await errorMessage(res);
      switch (res.status) {
        case 404:
          throw notFound(message ?? "Not found on the media server");
        case 409:
          throw conflict(message ?? "Conflict on the media server");
        case 400:
          throw badRequest(message ?? "Rejected by the media server");
      }
      // 401/403 mean our API key is wrong: a deployment problem, not the caller's.
      logger.warn(`Media server ${method} ${path} answered HTTP ${res.status}`);
      throw unavailable("Media server rejected the request");
    }

    if ((schema as z.ZodType) === Empty) return undefined as z.infer<S>;
    const parsed = schema.safeParse(await res.json().catch(() => undefined));
    if (!parsed.success) {
      logger.warn(`Media server ${method} ${path} returned an unexpected body`);
      throw unavailable("Media server returned an unexpected response");
    }
    return parsed.data;
  }
}

function unavailable(message: string, cause?: unknown): AppError {
  return new AppError("SERVICE_UNAVAILABLE", message, cause === undefined ? undefined : { cause });
}

/** The SFU's own error text (never a request body), kept short. */
async function errorMessage(res: Response): Promise<string | null> {
  const parsed = z
    .object({ error: z.object({ message: z.string() }) })
    .safeParse(await res.json().catch(() => undefined));
  return parsed.success ? parsed.data.error.message.slice(0, 200) : null;
}
