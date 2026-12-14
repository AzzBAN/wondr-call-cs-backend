import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { legBytes } from "../../scripts/lib/recording-legs";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "legs-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("legBytes (e2e: did the SFU record both legs, whatever the merge layout?)", () => {
  test("sums segment bytes per role and ignores the manifest, the merged file and other names", async () => {
    await Bun.write(join(dir, "CALLER-1000.ogg"), new Uint8Array(3));
    await Bun.write(join(dir, "CALLER-2000.ogg"), new Uint8Array(4));
    await Bun.write(join(dir, "AGENT-1500.ogg"), new Uint8Array(5));
    await Bun.write(join(dir, "manifest.json"), "{}");
    await Bun.write(join(dir, "merged.ogg"), new Uint8Array(99));
    await Bun.write(join(dir, "AGENT-x.ogg"), new Uint8Array(50));
    expect(await legBytes(dir)).toEqual({ caller: 7, agent: 5 });
  });

  test("a leg that never wrote a packet counts as 0 (empty file or no file)", async () => {
    await Bun.write(join(dir, "CALLER-1000.ogg"), new Uint8Array(3));
    await Bun.write(join(dir, "AGENT-1500.ogg"), new Uint8Array(0));
    expect(await legBytes(dir)).toEqual({ caller: 3, agent: 0 });
  });

  test("a missing directory is { caller: 0, agent: 0 }, not an error", async () => {
    expect(await legBytes(join(dir, "nope"))).toEqual({ caller: 0, agent: 0 });
  });
});
