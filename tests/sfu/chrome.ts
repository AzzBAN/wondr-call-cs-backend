// Headless Chrome driven over the DevTools protocol, just enough for the audio proof. No extra dependency.
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Chrome for Testing installed by agent-browser, or CHROME_BIN. Never the user's own browser profile. */
export function findChrome(): string | null {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const root = join(homedir(), ".agent-browser", "browsers");
  if (!existsSync(root)) return null;
  for (const dir of readdirSync(root).sort().reverse()) {
    const mac = join(root, dir, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing");
    if (existsSync(mac)) return mac;
    const linux = join(root, dir, "chrome");
    if (existsSync(linux)) return linux;
  }
  return null;
}

export type ChromePage = { evaluate<T>(expression: string): Promise<T>; close(): Promise<void> };

export type Chrome = {
  newPage(url: string): Promise<ChromePage>;
  close(): Promise<void>;
  /** Synchronous last resort (process exit handlers). */
  kill(): void;
};

export async function launchChrome(binary: string): Promise<Chrome> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await launchChromeOnce(binary);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function readDevToolsActivePort(profile: string): Promise<string | null> {
  try {
    const raw = await readFile(join(profile, "DevToolsActivePort"), "utf8");
    const [port, path] = raw.trim().split(/\r?\n/);
    if (port && /^\d+$/.test(port) && path?.startsWith("/")) {
      return `ws://127.0.0.1:${port}${path}`;
    }
  } catch {
    // file not written yet
  }
  return null;
}

async function launchChromeOnce(binary: string): Promise<Chrome> {
  const profile = await mkdtemp(join(tmpdir(), "sfu-chrome-"));
  const env: Record<string, string | undefined> = { ...process.env };
  // GitHub Actions Linux images set invalid/disabled DBUS_SESSION_BUS_ADDRESS values that stall Chrome startup.
  if (env.DBUS_SESSION_BUS_ADDRESS && !/^(unix|tcp):/.test(env.DBUS_SESSION_BUS_ADDRESS)) {
    delete env.DBUS_SESSION_BUS_ADDRESS;
  }

  const args = [
    binary,
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(process.platform === "linux" ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-breakpad",
    "--metrics-recording-only",
    "--password-store=basic",
    "--use-mock-keychain",
    "--disable-features=MediaRouter,OptimizationHints,Translate",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    "--mute-audio", // silences the speakers only; the call audio and its checks are unaffected
    "--autoplay-policy=no-user-gesture-required",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "about:blank",
  ];

  const proc = Bun.spawn(args, { stdout: "ignore", stderr: "pipe", env });

  async function cleanup(force = false) {
    try {
      proc.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
      // already exited
    }
    await Promise.race([proc.exited.catch(() => undefined), Bun.sleep(2_000)]);
    await rm(profile, { recursive: true, force: true }).catch(() => undefined);
  }

  // DevTools URL arrives on stderr and in <profile>/DevToolsActivePort once Chrome is ready.
  const wsUrl = await new Promise<string>(async (resolve, reject) => {
    let settled = false;
    const decoder = new TextDecoder();
    let text = "";
    const reader = proc.stderr.getReader();
    const tail = () => {
      const trimmed = text.trim();
      return trimmed ? ` (stderr: ${trimmed.slice(-400)})` : "";
    };
    const finish = (err: Error | null, url?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(portPoller);
      if (err) {
        void reader.cancel().catch(() => undefined);
        reject(err);
      } else {
        resolve(url!);
      }
    };
    const timer = setTimeout(() => finish(new Error(`Chrome did not start${tail()}`)), 15_000);
    const portPoller = setInterval(() => {
      void readDevToolsActivePort(profile).then((url) => {
        if (url) finish(null, url);
      });
    }, 100);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (settled) continue;
        text += decoder.decode(value);
        if (text.length > 8192) text = text.slice(-4096);
        const m = text.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) finish(null, m[1]!);
      }
      if (!settled) {
        const fallback = await readDevToolsActivePort(profile);
        if (fallback) finish(null, fallback);
        else finish(new Error(`Chrome exited before it was ready${tail()}`));
      }
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  }).catch(async (err) => {
    await cleanup(true);
    throw err;
  });

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("DevTools connection failed"));
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data));
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  };
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });

  return {
    async newPage(url) {
      const { targetId } = await send("Target.createTarget", { url });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      await send("Runtime.enable", {}, sessionId);
      return {
        async evaluate<T>(expression: string): Promise<T> {
          const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
          if (r.exceptionDetails) {
            throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluate failed");
          }
          return r.result.value as T;
        },
        async close() {
          await send("Target.closeTarget", { targetId }).catch(() => undefined);
        },
      };
    },
    async close() {
      ws.close();
      await cleanup();
    },
    kill() {
      proc.kill();
    },
  };
}
