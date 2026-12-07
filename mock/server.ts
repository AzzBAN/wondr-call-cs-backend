// Serves the 2-view interactive mockup app (Full Agents Workspace + Full Client Mobile View) on port 5173.
// Also reverse-proxies /api/**, /health*, /wondr/**, and /ws/signaling (HTTP + WebSocket) on the same origin,
// so opening it on a phone via `cloudflared tunnel --url http://localhost:5173` works over HTTPS with zero CORS
// or localhost issues (required by mobile browsers for microphone access).
import type { ServerWebSocket } from "bun";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.MOCK_PORT ?? 5173);
const BACKEND_ORIGIN = (process.env.MOCK_BACKEND_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, "");
const CORE_ORIGIN = (process.env.MOCK_CORE_URL ?? "http://127.0.0.1:4000").replace(/\/+$/, "");
const DIR = import.meta.dir;

function detectLanIp(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal) return a.address;
    }
  }
  return null;
}

async function bundleEntry(file: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(DIR, file)],
    target: "browser",
    minify: false,
  });
  if (!result.success) {
    console.error(`Failed to bundle ${file}:`, result.logs);
    process.exit(1);
  }
  return result.outputs[0]!.text();
}

const [agentJs, clientJs, indexHtml, agentHtml, clientHtml, stylesCss] = await Promise.all([
  bundleEntry("agent.ts"),
  bundleEntry("client.ts"),
  Bun.file(join(DIR, "index.html")).text(),
  Bun.file(join(DIR, "agent.html")).text(),
  Bun.file(join(DIR, "client.html")).text(),
  Bun.file(join(DIR, "shared", "styles.css")).text(),
]);

type WsProxyData = {
  upstreamUrl: string;
  upstreamHeaders: Record<string, string>;
  upstream: WebSocket | null;
  pending: (string | Uint8Array)[];
};

const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
];

async function proxyHttp(req: Request, targetOrigin: string): Promise<Response> {
  const url = new URL(req.url);
  const upstreamUrl = `${targetOrigin}${url.pathname}${url.search}`;
  const headers = new Headers(req.headers);
  for (const h of ["host", "origin", "referer", "accept-encoding", ...HOP_BY_HOP]) headers.delete(h);

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body: hasBody ? await req.arrayBuffer() : undefined,
      redirect: "manual",
    });
  } catch (err) {
    return Response.json(
      { success: false, error: { code: "UPSTREAM_UNAVAILABLE", message: `Cannot reach ${targetOrigin}: ${String(err)}` } },
      { status: 502 },
    );
  }

  const resHeaders = new Headers(upstream.headers);
  for (const h of HOP_BY_HOP) resHeaders.delete(h);
  // Same-origin proxy: drop upstream CORS headers so Safari/HTTP2 never sees a mismatched origin.
  resHeaders.delete("access-control-allow-origin");
  resHeaders.delete("access-control-allow-credentials");
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: resHeaders,
  });
}

const server = Bun.serve<WsProxyData>({
  port: PORT,
  hostname: "0.0.0.0",
  fetch(req, srv) {
    const url = new URL(req.url);
    const { pathname, search } = url;

    // 1. Proxy Socket.IO signaling (both WebSocket upgrade and Engine.IO HTTP polling)
    if (pathname.startsWith("/ws/signaling")) {
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const wsOrigin = BACKEND_ORIGIN.replace(/^http/, "ws");
        const upstreamHeaders: Record<string, string> = { origin: BACKEND_ORIGIN };
        const auth = req.headers.get("authorization");
        if (auth) upstreamHeaders.authorization = auth;
        const ok = srv.upgrade(req, {
          data: {
            upstreamUrl: `${wsOrigin}${pathname}${search}`,
            upstreamHeaders,
            upstream: null,
            pending: [],
          },
        });
        return ok ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
      }
      return proxyHttp(req, BACKEND_ORIGIN);
    }

    // 2. Proxy CS Backend REST + SSE + Health
    if (pathname.startsWith("/api/") || pathname === "/api" || pathname.startsWith("/health")) {
      return proxyHttp(req, BACKEND_ORIGIN);
    }

    // 3. Proxy Wondr Core Simulator Auth + JWKS
    if (pathname.startsWith("/wondr/")) {
      return proxyHttp(req, CORE_ORIGIN);
    }

    // 4. Static mockup routes
    switch (pathname) {
      case "/":
        return new Response(indexHtml, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      case "/agent":
      case "/agent/":
        return new Response(agentHtml, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      case "/client":
      case "/client/":
        return new Response(clientHtml, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      case "/agent.js":
        return new Response(agentJs, { headers: { "Content-Type": "text/javascript; charset=utf-8" } });
      case "/client.js":
        return new Response(clientJs, { headers: { "Content-Type": "text/javascript; charset=utf-8" } });
      case "/styles.css":
        return new Response(stylesCss, { headers: { "Content-Type": "text/css; charset=utf-8" } });
      default:
        return new Response("Not found", { status: 404 });
    }
  },
  websocket: {
    open(clientWs: ServerWebSocket<WsProxyData>) {
      const data = clientWs.data;
      const upstream = new WebSocket(data.upstreamUrl, { headers: data.upstreamHeaders } as unknown as string[]);
      data.upstream = upstream;

      upstream.addEventListener("open", () => {
        for (const msg of data.pending) upstream.send(msg);
        data.pending.length = 0;
      });
      upstream.addEventListener("message", (ev) => {
        if (typeof ev.data === "string" || ev.data instanceof Uint8Array) {
          clientWs.send(ev.data);
        } else if (ev.data instanceof ArrayBuffer) {
          clientWs.send(new Uint8Array(ev.data));
        }
      });
      upstream.addEventListener("close", (ev) => {
        try {
          clientWs.close(ev.code >= 1000 && ev.code <= 4999 ? ev.code : 1000, ev.reason);
        } catch {
          clientWs.close();
        }
      });
      upstream.addEventListener("error", () => {
        try {
          clientWs.close(1011, "Upstream signaling unavailable");
        } catch {
          // already closed
        }
      });
    },
    message(clientWs: ServerWebSocket<WsProxyData>, msg) {
      const data = clientWs.data;
      const payload = typeof msg === "string" ? msg : new Uint8Array(msg);
      if (data.upstream && data.upstream.readyState === WebSocket.OPEN) {
        data.upstream.send(payload);
      } else {
        data.pending.push(payload);
      }
    },
    close(clientWs: ServerWebSocket<WsProxyData>, code, reason) {
      try {
        clientWs.data.upstream?.close(code >= 1000 && code <= 4999 ? code : 1000, reason);
      } catch {
        clientWs.data.upstream?.close();
      }
    },
  },
});

const lanIp = detectLanIp();
console.log(`wondr Care Mockup ready (proxying /api -> ${BACKEND_ORIGIN}, /wondr -> ${CORE_ORIGIN})`);
console.log(`  Local Portal:  http://localhost:${server.port}/`);
console.log(`  Full Agents:   http://localhost:${server.port}/agent`);
console.log(`  Full Client:   http://localhost:${server.port}/client`);
if (lanIp) {
  console.log(`  LAN Wi-Fi:     http://${lanIp}:${server.port}/client (note: phone mic requires HTTPS)`);
}
console.log(`  Phone (HTTPS): cloudflared tunnel --url http://localhost:${server.port}`);
