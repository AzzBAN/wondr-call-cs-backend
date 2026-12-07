import { logger } from "./logger";

export type SweepStep = { name: string; run: () => Promise<unknown> };

/**
 * Runs the steps one after the other. A step that throws is logged and the next one still runs: a failing
 * ring-timeout sweep must not stop calls from being dispatched.
 */
export async function runSweep(steps: readonly SweepStep[]): Promise<void> {
  for (const step of steps) {
    try {
      await step.run();
    } catch (err) {
      logger.error(`Sweep step "${step.name}" failed`, err);
    }
  }
}
