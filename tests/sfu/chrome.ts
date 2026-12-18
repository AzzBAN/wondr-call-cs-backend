// Headless Chrome driven over the DevTools protocol, just enough for the audio proof. No extra dependency.
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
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
  const profile = await mkdtemp(join(tmpdir(), "sfu-chrome-"));
  const proc = Bun.spawn(
    [
      binary,
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-sync",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );

  async function cleanup() {
    proc.kill();
    await proc.exited.catch(() => undefined);
    await rm(profile, { recursive: true, force: true });
  }

  // The DevTools URL is printed on stderr once Chrome is ready.
  const wsUrl = await new Promise<string>(async (resolve, reject) => {
    const decoder = new TextDecoder();
    let text = "";
    const reader = proc.stderr.getReader();
    const tail = () => {
      const trimmed = text.trim();
      return trimmed ? ` (stderr: ${trimmed.slice(-400)})` : "";
    };
    const timer = setTimeout(() => {
      void reader.cancel().catch(() => undefined);
      reject(new Error(`Chrome did not start${tail()}`));
    }, 25_000);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
        const m = text.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) {
          clearTimeout(timer);
          reader.releaseLock();
          resolve(m[1]!);
          return;
        }
      }
      clearTimeout(timer);
      reject(new Error(`Chrome exited before it was ready${tail()}`));
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  }).catch(async (err) => {
    await cleanup();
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
