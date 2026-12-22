import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";

const proc = Bun.spawn(["bun", join(import.meta.dir, "../../mock/server.ts")], {
  env: { ...process.env, MOCK_PORT: "0" },
  stdout: "pipe",
  stderr: "inherit",
});
afterAll(() => proc.kill());

async function serverOrigin(): Promise<string> {
  let out = "";
  const reader = proc.stdout.getReader();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    out += new TextDecoder().decode(chunk.value);
    const match = out.match(/http:\/\/localhost:(\d+)\//);
    if (match) return `http://localhost:${match[1]}`;
  }
  throw new Error(`mock server did not start: ${out}`);
}

test("the agent page links the Leaflet stylesheet the mock serves", async () => {
  const origin = await serverOrigin();
  const html = await (await fetch(`${origin}/agent`)).text();
  const href = html.match(/href="(\/leaflet\.css\?v=[0-9a-f]+)"/)?.[1];
  expect(href).toBeDefined();
  const css = await fetch(`${origin}${href}`);
  expect(css.headers.get("content-type")).toContain("text/css");
  expect(await css.text()).toContain(".leaflet-container");
}, 30_000);
