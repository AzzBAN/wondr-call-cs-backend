// e2e helper: bytes the SFU wrote per leg for one call (segment files <ROLE>-<epochMs>.ogg in its recording dir).
// The merged file cannot prove both legs were recorded in mono or blend (one voice is enough to pass a level
// check), so the e2e looks at the per-leg segments instead.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const SEGMENT = /^(CALLER|AGENT)-\d+\.ogg$/;

/** Sum of segment file sizes per role in `dir`. A missing directory or an empty file counts as 0. */
export async function legBytes(dir: string): Promise<{ caller: number; agent: number }> {
  const totals = { caller: 0, agent: 0 };
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return totals;
  }
  for (const name of names) {
    const m = SEGMENT.exec(name);
    if (!m) continue;
    const { size } = await stat(join(dir, name));
    if (m[1] === "CALLER") totals.caller += size;
    else totals.agent += size;
  }
  return totals;
}
