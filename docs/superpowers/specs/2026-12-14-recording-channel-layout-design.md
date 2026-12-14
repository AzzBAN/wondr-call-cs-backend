# Recording channel layout setting: design

Date: 2026-12-14 · Size: small change

## Why

The merged call recording is always stereo, with the customer on the left and the agent on the right. That suits QA (you can tell who spoke, and overlapping speech stays clear), but it sounds odd to a normal listener, and on one earbud you only hear the customer. Each deployment should be able to choose the layout.

## Goals

- A new SFU setting, `SFU_RECORDING_CHANNELS`, with three values:
  - `stereo` (**default**, same as today): customer 100% left, agent 100% right.
  - `mono`: one channel, customer and agent mixed together.
  - `blend`: stereo, each voice 70% on its own side and 30% on the other, so both voices are in both ears and you can still tell who is who.
- An invalid value stops the SFU at startup with the usual config error, like every other `SFU_RECORDING_*` variable.

## Non-goals

- No per-call or per-user choice, and no switch in the player.
- Existing recordings are not converted. The setting applies only to recordings merged after it changes (including ones still waiting in the delivery outbox when the SFU restarts).
- The backend, database, encryption, storage and API do not change. The file is still `audio/ogg;codecs=opus`, and the layout is not stored as metadata (`ffprobe` shows it).

## Approaches considered

1. **SFU env setting applied in the ffmpeg merge (chosen).** The layout is decided in one place, `buildMergeArgs` in `sfu/recording/merge.ts`, and the SFU already gets its recording settings from env (`sfu/config.ts`).
2. Playback-only mono or blend in the player. Rejected: the user asked for a setting that changes the stored file.
3. Storing both stereo and mono files. Rejected: it doubles storage and encryption work for no stated need.

## Design

- `sfu/config.ts`: `SFU_RECORDING_CHANNELS: z.enum(["stereo","mono","blend"]).default("stereo")` (with `emptyIsUnset`), exposed as `SfuRecordingConfig.channels`. Add it to `.env.example`.
- `sfu/index.ts`: pass `channels` into `mergeRecording` options. `buildMergeArgs` takes the layout as a parameter.
- ffmpeg filter tail, after the existing per-role `[caller]`/`[agent]` mono chains:
  - `stereo`: the current `join … map=0.0-FL|1.0-FR`.
  - `mono`: `amix=inputs=2:normalize=0`, output with `-ac 1`.
  - `blend`: the stereo join, then `pan=stereo|FL=0.7*FL+0.3*FR|FR=0.3*FL+0.7*FR`.
  - `mono` and `blend` add an `alimiter` (auto-level off) so that when both people talk at once the sum does not clip. *(builder's call)*
  - `apad=whole_dur`, `-t`, Opus 48 kbps `voip` and Ogg output stay the same for all three. *(builder's call: keep one bitrate)*
- Tests:
  - `tests/sfu/recording/merge.test.ts`: the arguments for each layout.
  - SFU config test: default, each valid value, invalid value rejected.
  - The real-ffmpeg test in `room-recording.test.ts` (440 Hz caller / 880 Hz agent) also covers `mono` (1 channel containing both tones) and `blend` (2 channels; each has both tones, louder on its own side).
  - `tests/sfu/audio.test.ts` stays on stereo.
- `scripts/e2e-recording.ts` reads `SFU_RECORDING_CHANNELS` (default stereo) and checks the matching shape: `stereo`/`blend` → 2 channels, both non-silent; `mono` → 1 channel, non-silent. *(builder's call)*
- Docs: `.env.example`, `docs/rustfs-setup.md`, `docs/PRD.md`, `docs/plan/call-recording.md` and `CLAUDE.md` say "stereo by default, configurable via `SFU_RECORDING_CHANNELS`".

## Left to the builder

The exact limiter settings, and how the tests measure "louder on its own side" for `blend`.
