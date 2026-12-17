// Starts the headless Chrome + local page that run the media sessions of `load-calls.ts --media` (see media-peer.ts).
import { join } from "node:path";
import { findChrome, launchChrome, type Chrome, type ChromePage } from "../../tests/sfu/chrome";

export type MediaStats = { sessions: number; sendConnected: number; recvConnected: number; outboundBytes: number; inboundBytes: number; inboundLost: number; inboundPackets: number; outboundPackets: number; uplinkLost: number };

export type MediaHost = {
  /** Calls a function exported by media-peer.ts (join, waitStatus, consent, startMedia, leave) on the page that owns `arg.sid`. */
  call<T = unknown>(name: string, arg?: unknown): Promise<T>;
  /** Totals over all browsers. */
  stats(): Promise<MediaStats>;
  /** Sessions, connected sockets and call status counts over all browsers. */
  summary(): Promise<{ sessions: number; socketsUp: number; byStatus: Record<string, number> }>;
  close(): Promise<void>;
  /** Synchronous kill of Chrome, for process exit handlers. */
  kill(): void;
};

/**
 * The page is served from http://localhost:<port>: the backend only accepts Socket.IO handshakes from origins in its
 * CORS_ORIGINS, and http://localhost:3000 / :5173 are in the defaults. Pass another port or origin with --media-port.
 *
 * The sessions are spread over `browserCount` separate Chrome PROCESSES (one page each), not tabs of one Chrome. Per browser,
 * Chrome caps WebSockets (255 per host, 256 in total), opens only ONE WebSocket handshake at a time per server address, and
 * allows 500 RTCPeerConnections per renderer (every session uses two). With hundreds of sessions in one Chrome the call
 * sockets queue for many seconds and then fail ("websocket error"), which is a limit of the test machine, not of the server.
 */
export async function startMediaHost(port: number, browserCount = 1): Promise<MediaHost> {
  const chromePath = findChrome();
  if (!chromePath) throw new Error("Chrome for Testing not found. Run `agent-browser install` or set CHROME_BIN to a Chrome/Chromium binary.");

  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "media-peer.ts")], target: "browser" });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const script = await built.outputs[0]!.text();

  let web: ReturnType<typeof Bun.serve>;
  try {
    web = Bun.serve({
      port,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/") return new Response(`<!doctype html><meta charset="utf-8"><script type="module" src="/peer.js"></script>`, { headers: { "Content-Type": "text/html" } });
        if (path === "/peer.js") return new Response(script, { headers: { "Content-Type": "text/javascript" } });
        return new Response("not found", { status: 404 });
      },
    });
  } catch (err) {
    throw new Error(`cannot listen on port ${port} for the media page (${(err as Error).message}). Use --media-port with another allowed origin port (the server's CORS_ORIGINS must contain http://localhost:<port>).`);
  }

  const browsers: Chrome[] = [];
  const pages: ChromePage[] = [];
  try {
    await Promise.all(
      Array.from({ length: Math.max(1, browserCount) }, async (_, n) => {
        const chrome = await launchChrome(chromePath);
        browsers.push(chrome);
        const page = await chrome.newPage(`http://localhost:${port}/`);
        for (let i = 0; ; i++) {
          if ((await page.evaluate<string>("typeof startMedia")) === "function") break;
          if (i > 100) throw new Error("media page script did not load");
          await Bun.sleep(100);
        }
        pages[n] = page;
      }),
    );
  } catch (err) {
    await Promise.allSettled(browsers.map((b) => b.close()));
    web.stop(true);
    throw err;
  }
  /** Session ids are "c<index>" / "a<index>": the same index lands on the same browser. */
  const pageOf = (arg: unknown) => {
    const sid = (arg as { sid?: string } | undefined)?.sid ?? "";
    const n = Number.parseInt(sid.slice(1), 10);
    return pages[(Number.isFinite(n) ? n : 0) % pages.length]!;
  };

  return {
    call: (name, arg) => pageOf(arg).evaluate(`${name}(${arg === undefined ? "" : JSON.stringify(arg)})`),
    async stats() {
      const all = await Promise.all(pages.map((p) => p.evaluate<MediaStats>("stats()")));
      const sum = { sessions: 0, sendConnected: 0, recvConnected: 0, outboundBytes: 0, inboundBytes: 0, inboundLost: 0, inboundPackets: 0, outboundPackets: 0, uplinkLost: 0 };
      for (const a of all) for (const k of Object.keys(sum) as (keyof MediaStats)[]) sum[k] += a[k];
      return sum;
    },
    async summary() {
      const all = await Promise.all(pages.map((p) => p.evaluate<{ sessions: number; socketsUp: number; byStatus: Record<string, number> }>("sessionSummary()")));
      const out = { sessions: 0, socketsUp: 0, byStatus: {} as Record<string, number> };
      for (const a of all) {
        out.sessions += a.sessions;
        out.socketsUp += a.socketsUp;
        for (const [k, n] of Object.entries(a.byStatus)) out.byStatus[k] = (out.byStatus[k] ?? 0) + n;
      }
      return out;
    },
    kill: () => browsers.forEach((b) => b.kill()),
    async close() {
      await Promise.allSettled(browsers.map((b) => b.close()));
      web.stop(true);
    },
  };
}
