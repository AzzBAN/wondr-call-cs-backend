import type { Router } from "express";
import type { Server } from "node:http";
import { createApp } from "../../src/app";

/** Serves `routes` through the real createApp on a free port. */
export async function listen(routes: Router, o: { trustProxyHops?: number } = {}): Promise<{ base: string; server: Server }> {
  const app = createApp({ corsOrigins: [], nodeEnv: "test", routes, trustProxyHops: o.trustProxyHops });
  const listening = Promise.withResolvers<void>();
  const server = app.listen(0, () => listening.resolve());
  await listening.promise;
  const addr = server.address();
  return { base: `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`, server };
}

/** The JSON envelope, loosely typed for assertions. */
export type ApiBody = {
  data?: ({ items?: Record<string, unknown>[] } & Record<string, unknown>) | null;
  error?: { code: string; message: string; details?: { in: string; path: string; message: string }[] };
};

export async function send(
  base: string,
  method: string,
  path: string,
  o: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: ApiBody; headers: Headers }> {
  const headers: Record<string, string> = { ...o.headers };
  if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(base + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  return { status: res.status, body: (await res.json()) as ApiBody, headers: res.headers };
}
