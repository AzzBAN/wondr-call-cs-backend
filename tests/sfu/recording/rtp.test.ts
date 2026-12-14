import { describe, expect, test } from "bun:test";
import { parseRtp } from "../../../sfu/recording/rtp";

function rtp(opts: { seq?: number; ts?: number; ssrc?: number; csrc?: number; ext?: Uint8Array; pad?: number; payload?: number[] } = {}) {
  const csrc = opts.csrc ?? 0;
  const payload = opts.payload ?? [0xf8, 0xff, 0xfe];
  const ext = opts.ext ?? null;
  const pad = opts.pad ?? 0;
  const len = 12 + csrc * 4 + (ext ? ext.length : 0) + payload.length + pad;
  const b = new Uint8Array(len);
  const v = new DataView(b.buffer);
  b[0] = 0x80 | (pad ? 0x20 : 0) | (ext ? 0x10 : 0) | csrc;
  b[1] = 111;
  v.setUint16(2, opts.seq ?? 1);
  v.setUint32(4, opts.ts ?? 960);
  v.setUint32(8, opts.ssrc ?? 1234);
  let o = 12 + csrc * 4;
  if (ext) {
    b.set(ext, o);
    o += ext.length;
  }
  b.set(payload, o);
  if (pad) b[len - 1] = pad;
  return b;
}

describe("parseRtp", () => {
  test("reads seq, timestamp, ssrc and the payload", () => {
    const p = parseRtp(rtp({ seq: 65535, ts: 0xfffffff0, ssrc: 0xdeadbeef }));
    expect(p).not.toBeNull();
    expect(p!.seq).toBe(65535);
    expect(p!.timestamp).toBe(0xfffffff0);
    expect(p!.ssrc).toBe(0xdeadbeef);
    expect([...p!.payload]).toEqual([0xf8, 0xff, 0xfe]);
  });

  test("skips CSRCs, the header extension and padding", () => {
    const ext = new Uint8Array([0xbe, 0xde, 0x00, 0x02, 1, 2, 3, 4, 5, 6, 7, 8]); // 2 words of extension
    const p = parseRtp(rtp({ csrc: 2, ext, pad: 4, payload: [9, 8, 7] }));
    expect([...p!.payload]).toEqual([9, 8, 7]);
  });

  test("garbage is null, never an exception", () => {
    const bad: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array(11),
      (() => {
        const b = rtp();
        b[0] = 0x40; // version 1
        return b;
      })(),
      rtp({ payload: [] }), // no payload
      (() => {
        const b = rtp({ csrc: 15 }).slice(0, 20); // CSRC list past the end
        return b;
      })(),
      (() => {
        const b = rtp({ ext: new Uint8Array([0xbe, 0xde, 0xff, 0xff]) }); // extension longer than the packet
        return b;
      })(),
      (() => {
        const b = rtp({ pad: 1 });
        b[b.length - 1] = 200; // padding longer than the packet
        return b;
      })(),
      (() => {
        const b = rtp({ pad: 1 });
        b[b.length - 1] = 0; // zero padding length
        return b;
      })(),
    ];
    for (const b of bad) expect(parseRtp(b)).toBeNull();
    for (let i = 0; i < 500; i++) {
      const junk = crypto.getRandomValues(new Uint8Array(Math.floor(Math.random() * 64)));
      expect(() => parseRtp(junk)).not.toThrow();
    }
  });

  test("works on a Buffer view with a non-zero byte offset", () => {
    const inner = rtp({ seq: 7, payload: [1, 2] });
    const outer = Buffer.alloc(inner.length + 5);
    outer.set(inner, 5);
    const p = parseRtp(outer.subarray(5));
    expect(p!.seq).toBe(7);
    expect([...p!.payload]).toEqual([1, 2]);
  });
});
