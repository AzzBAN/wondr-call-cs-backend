# Recording Channel Layout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let each deployment pick the merged recording's channel layout, `stereo` | `mono` | `blend`, with the `SFU_RECORDING_CHANNELS` env var (default `stereo`).

**Architecture:** The layout is applied only in the SFU's offline ffmpeg merge (`buildMergeArgs` in `sfu/recording/merge.ts`). `sfu/config.ts` validates the env var, and `sfu/index.ts` passes it into `mergeRecording`. The backend, DB, storage, encryption and player are unchanged.

**Tech Stack:** Bun, TypeScript, zod, ffmpeg (`amix`, `join`, `pan`, `alimiter`), `bun:test`.

**Spec:** `docs/superpowers/specs/2026-12-14-recording-channel-layout-design.md`

## Global Constraints

- Env var `SFU_RECORDING_CHANNELS`, values exactly `stereo`, `mono`, `blend`; default `stereo`; empty string = unset (→ `stereo`); anything else fails SFU startup with an error naming `SFU_RECORDING_CHANNELS`.
- `stereo` output must stay byte-for-byte the same ffmpeg args as today (customer 100% left, agent 100% right).
- `mono`: one channel, customer + agent summed (`amix … normalize=0`), output `-ac 1`.
- `blend`: stereo, `pan=stereo|FL=0.7*FL+0.3*FR|FR=0.3*FL+0.7*FR`.
- `mono` and `blend` add `alimiter=limit=0.95:level=false` (checked against the local ffmpeg) before the final `apad`.
- Same Opus settings for all: `-c:a libopus -b:a 48k -application voip -f ogg`.
- Only `sfu/config.ts` reads `process.env` inside `sfu/` (existing rule). Add the var to `.env.example`.
- `bun run typecheck` and `bun test` must pass before finishing.

## Review Focus

- Customer and agent talking at the same moment in `mono`/`blend` must not clip. Pinned in Task 1 by asserting the limiter is in the graph for those two layouts and absent for `stereo`.
- In `mono`, a call where only one side has audio (the other side muted the whole time) must still give a 1-channel file with that side's voice. Pinned in Task 1 (`anullsrc` + `amix` for a single-role mono merge).
- A typo or wrong case (`MONO`, `mono `) must not silently fall back to stereo; it stops the SFU at startup. Pinned in Task 2.
- `SFU_RECORDING_CHANNELS=` (empty, as left in many `.env` files) means `stereo`. Pinned in Task 2.
- The e2e proof must not falsely pass or fail when a non-default layout is configured. Pinned in Task 3 (channel count and non-silence follow the layout).

---

### Task 1: Layout-aware ffmpeg merge

**Files:**
- Modify: `sfu/recording/merge.ts` (`MergeOptions`, `buildMergeArgs`, `merge`)
- Test: `tests/sfu/recording/merge.test.ts`, `tests/sfu/recording/room-recording.test.ts`

**Interfaces:**
- Produces (exported from `sfu/recording/merge.ts`):
  - `export const RECORDING_CHANNELS = ["stereo", "mono", "blend"] as const;`
  - `export type RecordingChannels = (typeof RECORDING_CHANNELS)[number];`
  - `buildMergeArgs(dir: string, segments: PlacedSegment[], durationMs: number, output: string, channels: RecordingChannels = "stereo"): string[]`
  - `MergeOptions.channels?: RecordingChannels` (default `"stereo"`), which `merge()` passes to `buildMergeArgs`.

- [ ] **Step 1: Write the failing tests in `merge.test.ts` (`describe("buildMergeArgs")`)**

Use the same three segments and `12_345` duration as the existing first test; `graph` = the `-filter_complex` value.

```ts
test("stereo is the default and has no limiter", () => {
  const segs = [/* same three segments as the first test */];
  expect(buildMergeArgs("/rec/X", segs, 12_345, "/rec/X/out.ogg", "stereo")).toEqual(buildMergeArgs("/rec/X", segs, 12_345, "/rec/X/out.ogg"));
  expect(graphOf(buildMergeArgs("/rec/X", segs, 12_345, "/rec/X/out.ogg"))).not.toContain("alimiter");
});

test("mono sums both roles into one channel, limited, -ac 1", () => {
  const args = buildMergeArgs("/rec/X", segs, 12_345, "/rec/X/out.ogg", "mono");
  expect(graphOf(args)).toContain("[caller][agent]amix=inputs=2:normalize=0:duration=longest,alimiter=limit=0.95:level=false,apad=whole_dur=12.345[out]");
  expect(graphOf(args)).not.toContain("join=");
  expect(args.slice(args.indexOf("-map"))).toEqual(["-map", "[out]", "-t", "12.345", "-ac", "1", "-c:a", "libopus", "-b:a", "48k", "-application", "voip", "-f", "ogg", "/rec/X/out.ogg"]);
});

test("blend joins to stereo then pans 70/30, limited", () => {
  const args = buildMergeArgs("/rec/X", segs, 12_345, "/rec/X/out.ogg", "blend");
  expect(graphOf(args)).toContain(
    "[caller][agent]join=inputs=2:channel_layout=stereo:map=0.0-FL|1.0-FR,pan=stereo|FL=0.7*FL+0.3*FR|FR=0.3*FL+0.7*FR,alimiter=limit=0.95:level=false,apad=whole_dur=12.345[out]",
  );
  expect(args).not.toContain("-ac");
});

test("mono with only one role recorded still mixes in silence for the other", () => {
  const g = graphOf(buildMergeArgs("/r", [{ role: "AGENT", file: "AGENT-1.ogg", startedAtMs: 1, offsetMs: 0 }], 1000, "/r/o.ogg", "mono"));
  expect(g).toContain("anullsrc=r=48000:cl=mono[caller]");
  expect(g).toContain("[caller][agent]amix=inputs=2");
});
```

(`graphOf = (a: string[]) => a[a.indexOf("-filter_complex") + 1]!`; hoist the shared segments into a `const` in the describe block.) Also add to `describe("mergeRecording")`: a test that `mergeRecording(m, { …, channels: "mono", spawn })` hands ffmpeg args containing `"-ac", "1"` (reuse the fake spawn from the "runs under nice…" test).

- [ ] **Step 2: Run, expect FAIL**

Run: `bun test tests/sfu/recording/merge.test.ts`
Expected: the new tests fail (extra argument ignored / `RecordingChannels` not exported); existing tests pass.

- [ ] **Step 3: Implement in `sfu/recording/merge.ts`**

Keep the per-role chains as they are; only the final filter and the `-ac 1` output option depend on `channels`. `stereo` must produce exactly today's args.

- [ ] **Step 4: Extend the real-ffmpeg test in `room-recording.test.ts`**

After the existing stereo assertions in the "caller (440 Hz) and agent (880 Hz)…" test, merge the same manifest again with `channels: "mono"`, then `"blend"` (each run overwrites `merged.ogg`; check it before the next run). Widen `bandLevel`'s `channel` parameter to `"FL" | "FR" | "c0"`, and use `pan=mono|c0=c0` for `"c0"`.

```ts
// mono
expect(probe(out).streams[0]).toMatchObject({ codec_name: "opus", channels: 1 });
expect(bandLevel(out, "c0", 440)).toBeGreaterThan(-40);
expect(bandLevel(out, "c0", 880)).toBeGreaterThan(-40);
// blend
expect(probe(out).streams[0]).toMatchObject({ codec_name: "opus", channels: 2 });
expect(bandLevel(out, "FL", 440)).toBeGreaterThan(bandLevel(out, "FL", 880) + 4); // ≈ 7.4 dB (0.7 vs 0.3)
expect(bandLevel(out, "FR", 880)).toBeGreaterThan(bandLevel(out, "FR", 440) + 4);
expect(bandLevel(out, "FL", 880)).toBeGreaterThan(-40); // the other voice is audible on each side
expect(bandLevel(out, "FR", 440)).toBeGreaterThan(-40);
```

(Extract the existing inline ffprobe call into a local `probe(file)` helper.) Raise the test timeout from 30 s to 60 s.

- [ ] **Step 5: Run, expect PASS**

Run: `bun test tests/sfu/recording/`
Expected: all pass (the room-recording suite runs only when ffmpeg + ffprobe are installed; they are on this machine).

- [ ] **Step 6: Commit**

```bash
git add sfu/recording/merge.ts tests/sfu/recording/merge.test.ts tests/sfu/recording/room-recording.test.ts
git commit -m "feat(sfu): stereo, mono and blend layouts for the recording merge"
```

### Task 2: `SFU_RECORDING_CHANNELS` setting and wiring

**Files:**
- Modify: `sfu/config.ts`, `sfu/index.ts:58`, `.env.example` (SFU recording block)
- Test: `tests/sfu/sfu.test.ts` (`describe("sfu config")`)

**Interfaces:**
- Consumes: `RECORDING_CHANNELS`, `RecordingChannels`, `MergeOptions.channels` from Task 1.
- Produces: `SfuRecordingConfig.channels: RecordingChannels`.

- [ ] **Step 1: Write the failing tests**

- In the "defaults…" test, add `channels: "stereo"` to the expected `recording` object.
- New test:

```ts
test("SFU_RECORDING_CHANNELS: stereo | mono | blend, empty = stereo, anything else refused", () => {
  for (const v of ["stereo", "mono", "blend"] as const) {
    expect(loadSfuConfig({ ...base, SFU_RECORDING_CHANNELS: v }, () => "10.0.0.5").recording.channels).toBe(v);
  }
  expect(loadSfuConfig({ ...base, SFU_RECORDING_CHANNELS: "" }, () => "10.0.0.5").recording.channels).toBe("stereo");
  for (const bad of ["MONO", "mono ", "left"]) {
    expect(() => loadSfuConfig({ ...base, SFU_RECORDING_CHANNELS: bad }, () => "10.0.0.5")).toThrow(/SFU_RECORDING_CHANNELS/);
  }
});
```

- [ ] **Step 2: Run, expect FAIL**

Run: `bun test tests/sfu/sfu.test.ts`
Expected: both tests fail on the missing `channels`.

- [ ] **Step 3: Implement**

- `sfu/config.ts`: `SFU_RECORDING_CHANNELS: emptyIsUnset(z.enum(RECORDING_CHANNELS).default("stereo"))`. Add `channels` to `SfuRecordingConfig`, with a JSDoc line (`stereo` = customer left / agent right, `mono` = mixed, `blend` = 70/30 both ears; it applies to merges after a restart).
- `sfu/index.ts`: pass `channels: rec.channels` into the `mergeRecording` options.
- `.env.example`: `SFU_RECORDING_CHANNELS=stereo` next to `SFU_RECORDING_MAX_SEC`, with a one-line comment listing the three values.

- [ ] **Step 4: Run, expect PASS**

Run: `bun test tests/sfu/ && bun run typecheck`
Expected: all pass, no type errors.

- [ ] **Step 5: Commit**

```bash
git add sfu/config.ts sfu/index.ts .env.example tests/sfu/sfu.test.ts
git commit -m "feat(sfu): SFU_RECORDING_CHANNELS setting (stereo default)"
```

### Task 3: e2e follows the layout + docs

**Files:**
- Modify: `scripts/e2e-recording.ts` (env block ~L97, checks ~L396-399)
- Modify docs: `docs/rustfs-setup.md`, `docs/PRD.md` (L120, L763, L809), `docs/plan/call-recording.md` (L45), `CLAUDE.md` (the `sfu/recording/` line in the folder layout, and the SFU row of the status table)

**Interfaces:**
- Consumes: the `SFU_RECORDING_CHANNELS` values from Task 2.

- [ ] **Step 1: Update `scripts/e2e-recording.ts`**

- At the top: `const channels = process.env.SFU_RECORDING_CHANNELS || "stereo";`. If it is not one of the three values, exit with a clear message before starting anything.
- Pass `SFU_RECORDING_CHANNELS: channels` in the SFU env block.
- Replace the two checks:
  - `"decrypted file is ${channels} Ogg Opus"`: `channels === 2`, or `1` for `mono`.
  - `stereo`/`blend`: keep "both channels non-silent (caller left, agent right)" with `channelPeakDb(plain, 0)` and `(plain, 1)`.
  - `mono`: `"mono channel non-silent"`, `channelPeakDb(plain, 0) > -40`.
- Print the layout in the run header.

- [ ] **Step 2: Verify the script still type-checks and its unit tests pass**

Run: `bun run typecheck && bun test tests/scripts/`
Expected: pass. (Running the full `bun run e2e:recording` needs the throwaway Oracle and RustFS and is optional; if they are up, run it once with the default and once with `SFU_RECORDING_CHANNELS=mono`, and expect every check to pass.)

- [ ] **Step 3: Update the docs**

Wherever they say the merge is "stereo", say "stereo by default (`SFU_RECORDING_CHANNELS`: `stereo` | `mono` | `blend`)". In `docs/rustfs-setup.md`'s SFU env table/section, add a row: the three values, the default, that it applies only to recordings merged after the SFU restarts, and that existing files are not converted.

- [ ] **Step 4: Full verification**

Run: `bun run typecheck && bun test`
Expected: 0 failures.

- [ ] **Step 5: Commit**

```bash
git add scripts/e2e-recording.ts docs/ CLAUDE.md
git commit -m "docs(recording): document SFU_RECORDING_CHANNELS; e2e checks the configured layout"
```
