import { createSocket } from "node:dgram";
import { createServer, type Server } from "node:net";
import type { Server as HttpServer } from "node:http";
import { createSfuApp, type RecordingHealth } from "../../sfu/app";
import { createMediaServer, type MediaServer, type MediaServerOptions } from "../../sfu/media";

export const API_KEY = "test-sfu-api-key-0123456789";

const canBindTcp = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s: Server = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "0.0.0.0", () => s.close(() => resolve(true)));
  });

const canBindUdp = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = createSocket("udp4");
    s.once("error", () => resolve(false));
    s.bind(port, "0.0.0.0", () => s.close(() => resolve(true)));
  });

/** First port of `count` consecutive ports that are free for UDP and TCP (random start, so parallel runs rarely collide). */
export async function freeRtcPorts(count: number): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 30000 + Math.floor(Math.random() * 20000);
    let ok = true;
    for (let i = 0; i < count && ok; i++) ok = (await canBindTcp(base + i)) && (await canBindUdp(base + i));
    if (ok) return base;
  }
  throw new Error("No free RTC ports found");
}

export type TestSfu = {
  media: MediaServer;
  baseUrl: string;
  rtcPort: number;
  stop(): Promise<void>;
};

const started: TestSfu[] = [];

/** Real mediasoup workers + the real Express app on free ports. */
export async function startTestSfu(
  opts: Partial<Pick<MediaServerOptions, "workers" | "roomIdleMs" | "sweepIntervalMs" | "workerRestartDelayMs" | "clock" | "recording">> & {
    recordingHealth?: () => RecordingHealth;
  } = {},
): Promise<TestSfu> {
  const { recordingHealth, ...mediaOpts } = opts;
  const workers = opts.workers ?? 1;
  const rtcPort = await freeRtcPorts(workers);
  const media = createMediaServer({
    rtcPort,
    workers,
    announcedIp: "127.0.0.1",
    log: { info: () => {}, warn: () => {}, error: () => {} },
    ...mediaOpts,
  });
  await media.start();
  const app = createSfuApp({ media, apiKey: API_KEY, logError: () => {}, recordingHealth });
  const listening = Promise.withResolvers<void>();
  const http: HttpServer = app.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const addr = http.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const sfu: TestSfu = {
    media,
    baseUrl: `http://127.0.0.1:${port}`,
    rtcPort,
    async stop() {
      http.close();
      http.closeAllConnections();
      await media.close();
    },
  };
  started.push(sfu);
  return sfu;
}

export async function stopAllTestSfus(): Promise<void> {
  await Promise.all(started.splice(0).map((s) => s.stop()));
}

/** Minimal valid Opus RTP parameters of a sender (a real browser sends the same shape). */
export const OPUS_RTP_PARAMETERS = {
  codecs: [
    {
      mimeType: "audio/opus",
      payloadType: 111,
      clockRate: 48000,
      channels: 2,
      parameters: { minptime: 10, useinbandfec: 1 },
      rtcpFeedback: [],
    },
  ],
  headerExtensions: [],
  encodings: [{ ssrc: 111111111 }],
  rtcp: { cname: "test", reducedSize: true },
};
