import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildOggPage,
  createOggOpusWriter,
  oggCrc32,
  opusPacketSamples,
  OPUS_PRE_SKIP,
  OPUS_SILENCE_FRAME,
} from "../../../sfu/recording/ogg-opus-writer";
import { parseOggPages } from "./ogg";

// First page of a file written by ffmpeg 9 (libopus): BOS + OpusHead, CRC d3aee2b0.
const FFMPEG_FIRST_PAGE = Uint8Array.from(
  Buffer.from("4f676753000200000000000000004de021f600000000b0e2aed301134f707573486561640101380180bb0000000000", "hex"),
);

/** A 20 ms CELT packet with a recognisable body. */
const frame = (tag: number) => new Uint8Array([0xfc, tag, tag]);

function collect() {
  const chunks: Uint8Array[] = [];
  let flushes = 0;
  return {
    sink: { write: (b: Uint8Array) => void chunks.push(b), flush: () => void flushes++ },
    bytes: () => Buffer.concat(chunks),
    get flushes() {
      return flushes;
    },
  };
}

describe("Ogg page and CRC", () => {
  test("the CRC matches a page written by ffmpeg, and buildOggPage reproduces that page byte for byte", () => {
    const zeroed = FFMPEG_FIRST_PAGE.slice();
    zeroed.fill(0, 22, 26);
    expect(oggCrc32(zeroed)).toBe(0xd3aee2b0);
    const [page] = parseOggPages(FFMPEG_FIRST_PAGE);
    const rebuilt = buildOggPage({ headerType: page!.headerType, granule: page!.granule, serial: page!.serial, sequence: page!.sequence, packet: page!.packet });
    expect(Buffer.from(rebuilt).toString("hex")).toBe(Buffer.from(FFMPEG_FIRST_PAGE).toString("hex"));
  });

  test("packets of 255 bytes or more get correct lacing", () => {
    for (const size of [0, 254, 255, 256, 510, 1275]) {
      const page = buildOggPage({ headerType: 0, granule: 0n, serial: 1, sequence: 0, packet: new Uint8Array(size) });
      const [parsed] = parseOggPages(page);
      expect(parsed!.packet.length).toBe(size);
      const lacing = page.subarray(27, 27 + page[26]!);
      expect(lacing[lacing.length - 1]).toBeLessThan(255);
    }
  });

  test("opusPacketSamples reads the TOC", () => {
    expect(opusPacketSamples(OPUS_SILENCE_FRAME)).toBe(960); // CELT 20 ms
    expect(opusPacketSamples(new Uint8Array([0x08]))).toBe(960); // SILK NB 20 ms
    expect(opusPacketSamples(new Uint8Array([0x18]))).toBe(2880); // SILK NB 60 ms
    expect(opusPacketSamples(new Uint8Array([0xf9]))).toBe(1920); // CELT 20 ms x2
    expect(opusPacketSamples(new Uint8Array([0xe3, 0x03]))).toBe(360); // CELT 2.5 ms x3
    expect(opusPacketSamples(new Uint8Array([0x1b, 0x03]))).toBeNull(); // 3 x 60 ms > 120 ms
    expect(opusPacketSamples(new Uint8Array([0x03]))).toBeNull(); // code 3 without count
    expect(opusPacketSamples(new Uint8Array([]))).toBeNull();
  });
});

describe("OggOpusWriter", () => {
  test("OpusHead (v1, 2 ch, pre-skip 312, 48 kHz, family 0), OpusTags, then one packet per page with cumulative granules", () => {
    const out = collect();
    const w = createOggOpusWriter({ sink: out.sink, serial: 77 });
    for (let i = 0; i < 3; i++) expect(w.writePacket({ seq: 10 + i, timestamp: 1000 + i * 960, payload: frame(i) })).toBe(true);
    w.close();
    const pages = parseOggPages(out.bytes());
    expect(pages).toHaveLength(5);
    expect(pages.map((p) => p.sequence)).toEqual([0, 1, 2, 3, 4]);
    expect(pages.every((p) => p.serial === 77)).toBe(true);
    expect(pages.map((p) => p.headerType)).toEqual([0x02, 0, 0, 0, 0x04]);
    expect(pages.map((p) => Number(p.granule))).toEqual([0, 0, 960, 1920, 2880]);

    const head = pages[0]!.packet;
    expect(new TextDecoder().decode(head.subarray(0, 8))).toBe("OpusHead");
    const hv = new DataView(head.buffer);
    expect([head[8], head[9], hv.getUint16(10, true), hv.getUint32(12, true), head[18]]).toEqual([1, 2, OPUS_PRE_SKIP, 48000, 0]);
    const tags = new TextDecoder().decode(pages[1]!.packet);
    expect(tags.startsWith("OpusTags")).toBe(true);
    expect(tags).toContain("wondr-care-sfu");
    expect([...pages[2]!.packet]).toEqual([...frame(0)]);

    for (const p of pages) {
      const zeroed = p.raw.slice();
      zeroed.fill(0, 22, 26);
      expect(oggCrc32(zeroed)).toBe(p.crc);
    }
    expect(w.packets).toBe(3);
  });

  test("a timestamp gap over 20 ms is filled with floor(Δ/960) − 1 silence frames", () => {
    const out = collect();
    const w = createOggOpusWriter({ sink: out.sink, serial: 1 });
    w.writePacket({ seq: 1, timestamp: 0, payload: frame(1) });
    w.writePacket({ seq: 2, timestamp: 960 * 4, payload: frame(2) }); // 3 frames missing
    w.writePacket({ seq: 3, timestamp: 960 * 5 + 100, payload: frame(3) }); // jitter < 20 ms: no fill
    w.close();
    expect(w.silenceFrames).toBe(3);
    const audio = parseOggPages(out.bytes()).slice(2);
    expect(audio.map((p) => Buffer.from(p.packet).toString("hex"))).toEqual(["fc0101", "f8fffe", "f8fffe", "f8fffe", "fc0202", "fc0303"]);
    expect(Number(audio[audio.length - 1]!.granule)).toBe(6 * 960);
  });

  test("late and duplicate packets are dropped, with 16-bit sequence wraparound", () => {
    const out = collect();
    const w = createOggOpusWriter({ sink: out.sink, serial: 1 });
    expect(w.writePacket({ seq: 65534, timestamp: 0, payload: frame(1) })).toBe(true);
    expect(w.writePacket({ seq: 65534, timestamp: 0, payload: frame(1) })).toBe(false); // duplicate
    expect(w.writePacket({ seq: 65535, timestamp: 960, payload: frame(2) })).toBe(true);
    expect(w.writePacket({ seq: 0, timestamp: 1920, payload: frame(3) })).toBe(true); // wrapped
    expect(w.writePacket({ seq: 65535, timestamp: 960, payload: frame(2) })).toBe(false); // late
    expect(w.writePacket({ seq: 1, timestamp: 2880, payload: new Uint8Array(0) })).toBe(false); // malformed
    expect(w.writePacket({ seq: 1, timestamp: 2880, payload: frame(4) })).toBe(true);
    w.close();
    expect(w.packets).toBe(4);
    expect(w.silenceFrames).toBe(0);
    expect(w.writePacket({ seq: 2, timestamp: 3840, payload: frame(5) })).toBe(false); // after close
    expect(parseOggPages(out.bytes()).slice(2).map((p) => p.packet[1])).toEqual([1, 2, 3, 4]);
  });

  test("a backwards timestamp jump inserts nothing; a huge jump is capped", () => {
    const out = collect();
    const w = createOggOpusWriter({ sink: out.sink, serial: 1, maxGapFrames: 10 });
    w.writePacket({ seq: 1, timestamp: 100_000, payload: frame(1) });
    w.writePacket({ seq: 2, timestamp: 50_000, payload: frame(2) });
    expect(w.silenceFrames).toBe(0);
    w.writePacket({ seq: 3, timestamp: 50_000 + 960 * 1_000_000, payload: frame(3) });
    expect(w.silenceFrames).toBe(10);
  });

  test("flushes about once per second of audio, and on close", () => {
    const out = collect();
    const w = createOggOpusWriter({ sink: out.sink, serial: 1 });
    for (let i = 0; i < 150; i++) w.writePacket({ seq: i, timestamp: i * 960, payload: frame(1) }); // 3 s
    expect(out.flushes).toBe(2);
    w.close();
    expect(out.flushes).toBe(3);
    w.close(); // idempotent
    expect(out.flushes).toBe(3);
  });

  test("closing without audio still ends the stream with an EOS page", () => {
    const out = collect();
    createOggOpusWriter({ sink: out.sink, serial: 1 }).close();
    const pages = parseOggPages(out.bytes());
    expect(pages.map((p) => p.headerType)).toEqual([0x02, 0, 0x04]);
  });
});

const ffprobe = Bun.which("ffprobe");
const ffmpeg = Bun.which("ffmpeg");
const withFfmpeg = ffprobe && ffmpeg ? describe : describe.skip;

withFfmpeg("Ogg Opus round trip through ffprobe/ffmpeg", () => {
  let dir = "";
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("ffprobe reads a 2-channel Opus stream of the written duration, and ffmpeg decodes it without errors", async () => {
    dir = await mkdtemp(join(tmpdir(), "ogg-writer-"));
    const path = join(dir, "leg.ogg");
    const sink = Bun.file(path).writer();
    const w = createOggOpusWriter({ sink: { write: (b) => void sink.write(b), flush: () => void sink.flush() }, serial: 42 });
    // 2 s of audio with a 1 s hole in the middle (filled with silence) = 3 s.
    for (let i = 0; i < 50; i++) w.writePacket({ seq: i, timestamp: i * 960, payload: OPUS_SILENCE_FRAME });
    for (let i = 0; i < 50; i++) w.writePacket({ seq: 50 + i, timestamp: (100 + i) * 960, payload: OPUS_SILENCE_FRAME });
    w.close();
    await sink.end();

    const probe = Bun.spawnSync([ffprobe!, "-v", "error", "-show_entries", "stream=codec_name,channels:format=duration", "-of", "json", path]);
    expect(probe.exitCode).toBe(0);
    const info = JSON.parse(probe.stdout.toString());
    expect(info.streams[0]).toMatchObject({ codec_name: "opus", channels: 2 });
    expect(Number(info.format.duration)).toBeCloseTo(3, 1);

    const decode = Bun.spawnSync([ffmpeg!, "-v", "error", "-xerror", "-i", path, "-f", "null", "-"]);
    expect(decode.exitCode).toBe(0);
    expect(decode.stderr.toString()).toBe("");
  });
});
