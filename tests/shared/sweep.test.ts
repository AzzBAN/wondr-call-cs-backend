import { describe, expect, test } from "bun:test";
import { setupLogger } from "../../src/shared/logger";
import { runSweep } from "../../src/shared/sweep";

setupLogger("silent");

describe("runSweep", () => {
  test("runs the steps in order", async () => {
    const order: string[] = [];
    await runSweep([
      { name: "a", run: async () => void order.push("a") },
      { name: "b", run: async () => void order.push("b") },
    ]);
    expect(order).toEqual(["a", "b"]);
  });

  test("a failing step does not skip the ones after it", async () => {
    const order: string[] = [];
    await runSweep([
      { name: "ring", run: async () => void order.push("ring") },
      { name: "wrap-up", run: async () => { throw new Error("db down"); } },
      { name: "missed", run: () => { throw new Error("sync failure"); } },
      { name: "dispatch", run: async () => void order.push("dispatch") },
    ]);
    expect(order).toEqual(["ring", "dispatch"]);
  });
});
