// Ogg Opus muxer (RFC 3533 + RFC 7845) for RTP Opus payloads. Pure: bytes go to an injected sink.
// One Opus packet per page; granulepos = cumulative 48 kHz samples.

export type OggSink = {
  write(bytes: Uint8Array): void;
  /** Called at most about once per `flushEverySamples` of audio, and on close. */
  flush?(): void;
};

export type OggOpusWriterOptions = {
  sink: OggSink;
  /** Ogg bitstream serial number. */
  serial: number;
  /** Default 48000 (~1 s of audio). */
  flushEverySamples?: number;
  /** Longest gap (in 20 ms frames) filled with silence; a bigger jump is treated as this. Default 10 min. */
  maxGapFrames?: number;
};

export type OpusRtpInput = { seq: number; timestamp: number; payload: Uint8Array };

export const OPUS_PRE_SKIP = 312;
export const VENDOR = "wondr-care-sfu";
/** A 20 ms Opus frame that decodes to silence (CELT, mono, one frame). */
export const OPUS_SILENCE_FRAME = new Uint8Array([0xf8, 0xff, 0xfe]);
const SILENCE_SAMPLES = 960;
const DEFAULT_MAX_GAP_FRAMES = 30_000;

const HEADER_BOS = 0x02;
const HEADER_EOS = 0x04;

// --- CRC-32, Ogg flavour: polynomial 0x04C11DB7, no reflection, init 0, no final xor ------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

export function oggCrc32(bytes: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]!) & 0xff]!) >>> 0;
  return crc;
}

// --- Opus TOC (RFC 6716 §3.1) -------------------------------------------------------------------

/** Samples at 48 kHz in one Opus packet, from its TOC byte. null when the packet is malformed. */
export function opusPacketSamples(packet: Uint8Array): number | null {
  if (packet.length < 1) return null;
  const toc = packet[0]!;
  const config = toc >> 3;
  let frameSamples: number;
  if (config < 12) frameSamples = [480, 960, 1920, 2880][config & 3]!;
  else if (config < 16) frameSamples = [480, 960][config & 1]!;
  else frameSamples = [120, 240, 480, 960][config & 3]!;
  const code = toc & 3;
  let frames: number;
  if (code === 0) frames = 1;
  else if (code < 3) frames = 2;
  else {
    if (packet.length < 2) return null;
    frames = packet[1]! & 0x3f;
    if (frames === 0) return null;
  }
  const total = frames * frameSamples;
  return total > 5760 ? null : total;
}

// --- pages ----------------------------------------------------------------------------------

export function buildOggPage(opts: { headerType: number; granule: bigint; serial: number; sequence: number; packet: Uint8Array | null }): Uint8Array {
  const { packet } = opts;
  const lacing: number[] = [];
  if (packet) {
    let left = packet.length;
    while (left >= 255) {
      lacing.push(255);
      left -= 255;
    }
    lacing.push(left);
  }
  if (lacing.length > 255) throw new Error("Opus packet too large for one Ogg page");
  const headerLength = 27 + lacing.length;
  const page = new Uint8Array(headerLength + (packet?.length ?? 0));
  const view = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  page[4] = 0; // version
  page[5] = opts.headerType;
  view.setBigUint64(6, BigInt.asUintN(64, opts.granule), true);
  view.setUint32(14, opts.serial >>> 0, true);
  view.setUint32(18, opts.sequence >>> 0, true);
  // CRC (22..25) stays 0 while computing.
  page[26] = lacing.length;
  page.set(lacing, 27);
  if (packet) page.set(packet, headerLength);
  view.setUint32(22, oggCrc32(page), true);
  return page;
}

function opusHead(): Uint8Array {
  const head = new Uint8Array(19);
  const view = new DataView(head.buffer);
  head.set(new TextEncoder().encode("OpusHead"), 0);
  head[8] = 1; // version
  head[9] = 2; // channels
  view.setUint16(10, OPUS_PRE_SKIP, true);
  view.setUint32(12, 48000, true); // input sample rate (informational)
  view.setInt16(16, 0, true); // output gain
  head[18] = 0; // mapping family 0
  return head;
}

function opusTags(): Uint8Array {
  const vendor = new TextEncoder().encode(VENDOR);
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  const view = new DataView(tags.buffer);
  tags.set(new TextEncoder().encode("OpusTags"), 0);
  view.setUint32(8, vendor.length, true);
  tags.set(vendor, 12);
  view.setUint32(12 + vendor.length, 0, true); // no user comments
  return tags;
}

export type OggOpusWriter = {
  /** Writes one RTP Opus payload. Returns false when the packet was dropped (late, duplicate or malformed). */
  writePacket(input: OpusRtpInput): boolean;
  /** Writes the EOS page and flushes. Idempotent. */
  close(): void;
  readonly packets: number;
  readonly silenceFrames: number;
  /** Cumulative 48 kHz samples written so far. */
  readonly granule: number;
};

export function createOggOpusWriter(opts: OggOpusWriterOptions): OggOpusWriter {
  const { sink, serial } = opts;
  const flushEvery = opts.flushEverySamples ?? 48_000;
  const maxGapFrames = opts.maxGapFrames ?? DEFAULT_MAX_GAP_FRAMES;

  let sequence = 0;
  let granule = 0;
  let lastFlushGranule = 0;
  let packets = 0;
  let silenceFrames = 0;
  let lastSeq: number | null = null;
  let lastTimestamp = 0;
  let lastSamples = 0;
  let closed = false;
  // The last page is held back so close() can mark it EOS.
  let pending: { packet: Uint8Array; granule: number } | null = null;

  const emit = (headerType: number, pageGranule: number, packet: Uint8Array | null) => {
    sink.write(buildOggPage({ headerType, granule: BigInt(pageGranule), serial, sequence: sequence++, packet }));
  };

  emit(HEADER_BOS, 0, opusHead());
  emit(0, 0, opusTags());

  const queue = (packet: Uint8Array, samples: number) => {
    if (pending) {
      emit(0, pending.granule, pending.packet);
      if (pending.granule - lastFlushGranule >= flushEvery) {
        lastFlushGranule = pending.granule;
        sink.flush?.();
      }
    }
    granule += samples;
    pending = { packet, granule };
  };

  return {
    writePacket({ seq, timestamp, payload }) {
      if (closed) return false;
      const samples = opusPacketSamples(payload);
      if (samples === null) return false;
      if (lastSeq !== null) {
        const ahead = (seq - lastSeq) & 0xffff;
        if (ahead === 0 || ahead >= 0x8000) return false; // duplicate or late
        const delta = (timestamp - lastTimestamp) | 0; // signed 32-bit, wraps correctly
        const missing = delta - lastSamples;
        if (missing >= SILENCE_SAMPLES) {
          const frames = Math.min(Math.floor(missing / SILENCE_SAMPLES), maxGapFrames);
          for (let i = 0; i < frames; i++) queue(OPUS_SILENCE_FRAME, SILENCE_SAMPLES);
          silenceFrames += frames;
        }
      }
      // Copy: the payload may be a view into a buffer that the caller reuses.
      queue(payload.slice(), samples);
      lastSeq = seq;
      lastTimestamp = timestamp;
      lastSamples = samples;
      packets++;
      return true;
    },

    close() {
      if (closed) return;
      closed = true;
      if (pending) emit(HEADER_EOS, pending.granule, pending.packet);
      else emit(HEADER_EOS, granule, null);
      pending = null;
      sink.flush?.();
    },

    get packets() {
      return packets;
    },
    get silenceFrames() {
      return silenceFrames;
    },
    get granule() {
      return granule;
    },
  };
}
