// Test helper: splits an Ogg stream into pages.
export type OggPage = { headerType: number; granule: bigint; serial: number; sequence: number; crc: number; packet: Uint8Array; raw: Uint8Array };

export function parseOggPages(input: Uint8Array): OggPage[] {
  // A plain Uint8Array copy: Buffer#slice would return views into the caller's bytes.
  const bytes = new Uint8Array(input);
  const pages: OggPage[] = [];
  let o = 0;
  while (o < bytes.length) {
    const v = new DataView(bytes.buffer, bytes.byteOffset + o);
    if (String.fromCharCode(...bytes.subarray(o, o + 4)) !== "OggS") throw new Error(`no page at ${o}`);
    const n = bytes[o + 26]!;
    let size = 0;
    for (let i = 0; i < n; i++) size += bytes[o + 27 + i]!;
    const headerLength = 27 + n;
    pages.push({
      headerType: bytes[o + 5]!,
      granule: v.getBigUint64(6, true),
      serial: v.getUint32(14, true),
      sequence: v.getUint32(18, true),
      crc: v.getUint32(22, true),
      packet: bytes.slice(o + headerLength, o + headerLength + size),
      raw: bytes.slice(o, o + headerLength + size),
    });
    o += headerLength + size;
  }
  return pages;
}
