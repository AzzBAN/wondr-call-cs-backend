// Minimal RTP header parser (RFC 3550 §5.1) for the recorder. Pure; never throws.

export type RtpPacket = {
  /** 16-bit sequence number. */
  seq: number;
  /** 32-bit RTP timestamp (48 kHz for Opus). */
  timestamp: number;
  ssrc: number;
  payload: Uint8Array;
};

const FIXED_HEADER = 12;

/** Parses one RTP packet. Returns null for anything that is not a well-formed RTP v2 packet with a payload. */
export function parseRtp(packet: Uint8Array): RtpPacket | null {
  if (packet.length < FIXED_HEADER) return null;
  const b0 = packet[0]!;
  if (b0 >> 6 !== 2) return null;
  const padding = (b0 & 0x20) !== 0;
  const extension = (b0 & 0x10) !== 0;
  const csrcCount = b0 & 0x0f;

  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  let offset = FIXED_HEADER + csrcCount * 4;
  if (offset > packet.length) return null;
  if (extension) {
    if (offset + 4 > packet.length) return null;
    const words = view.getUint16(offset + 2);
    offset += 4 + words * 4;
    if (offset > packet.length) return null;
  }

  let end = packet.length;
  if (padding) {
    const padLength = packet[packet.length - 1]!;
    if (padLength === 0 || end - padLength < offset) return null;
    end -= padLength;
  }
  if (end <= offset) return null;

  return {
    seq: view.getUint16(2),
    timestamp: view.getUint32(4),
    ssrc: view.getUint32(8),
    payload: packet.subarray(offset, end),
  };
}
