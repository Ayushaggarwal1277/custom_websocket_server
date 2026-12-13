/** Everything a frame says about its payload (RFC 6455 section 5.2). */
export interface FrameHeader {
  /** Whether this is the last frame of a message. */
  fin: boolean;
  /** The three reserved bits as one number. Always 0 unless an extension is in use. */
  rsv: number;
  opcode: number;
  masked: boolean;
  payloadLength: number;
}

export type HeaderResult =
  | { status: 'incomplete' }
  | { status: 'malformed' }
  /** `rest` is whatever follows the header: the masking key, if there is one, and then the payload. */
  | { status: 'complete'; header: FrameHeader; rest: Buffer };

/** In the 7 bit length field, these mean that the real length follows in the next 2 or 8 bytes. */
const LENGTH_IN_16_BITS = 126;
const LENGTH_IN_64_BITS = 127;

/** Parses the header at the start of `data`. Call it again with more bytes while it returns `incomplete`. */
export function parseFrameHeader(data: Buffer): HeaderResult {
  if (data.length < 2) return { status: 'incomplete' };
  const first = data.readUInt8(0);
  const second = data.readUInt8(1);

  let size = 2;
  let payloadLength = second & 0b0111_1111;
  if (payloadLength === LENGTH_IN_16_BITS) {
    size = 4;
    if (data.length < size) return { status: 'incomplete' };
    payloadLength = data.readUInt16BE(2);
  } else if (payloadLength === LENGTH_IN_64_BITS) {
    size = 10;
    if (data.length < size) return { status: 'incomplete' };
    payloadLength = Number(data.readBigUInt64BE(2));
    // The RFC forbids lengths of 2^63 and up. Ours stop at 2^53, where numbers stop being exact.
    if (!Number.isSafeInteger(payloadLength)) return { status: 'malformed' };
  }

  const header: FrameHeader = {
    fin: (first & 0b1000_0000) !== 0,
    rsv: (first & 0b0111_0000) >> 4,
    opcode: first & 0b0000_1111,
    masked: (second & 0b1000_0000) !== 0,
    payloadLength,
  };
  return { status: 'complete', header, rest: data.subarray(size) };
}
