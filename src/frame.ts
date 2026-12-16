import { CloseCode, reject, type Rejection } from './close.ts';
import { Opcode } from './opcodes.ts';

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

export type FrameResult =
  /** Once the header has arrived, `needed` is how many bytes the whole frame takes, counted from its start. */
  | { status: 'incomplete'; needed?: number }
  | Rejection
  /** `rest` is whatever follows the frame, such as the start of the next one. */
  | { status: 'complete'; header: FrameHeader; payload: Buffer; rest: Buffer };

const MASKING_KEY_BYTES = 4;

/** Stops a client from filling memory with one enormous frame, or one enormous message made of many frames. */
export const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

/** Control frames (close, ping, pong) must fit in one short frame (RFC 6455 section 5.5). */
const MAX_CONTROL_PAYLOAD_BYTES = 125;

/** Control frames have opcodes 0x8 to 0xF, the ones with the top opcode bit set. */
export function isControlFrame(opcode: number): boolean {
  return (opcode & 0b1000) !== 0;
}

/** The RFC reserves the other opcodes for later use, so a frame with one can't be understood. */
const KNOWN_OPCODES: ReadonlySet<number> = new Set(Object.values(Opcode));

/** Parses the client frame at the start of `data`. Call it again with more bytes while it returns `incomplete`. */
export function parseClientFrame(data: Buffer): FrameResult {
  const result = parseFrameHeader(data);
  if (result.status === 'incomplete') return result;
  if (result.status === 'malformed') return reject(CloseCode.ProtocolError, 'the payload length is invalid');

  // All of these are known from the header, so don't wait for a payload we won't use.
  const { header, rest: body } = result;
  if (!header.masked) return reject(CloseCode.ProtocolError, 'client frames must be masked');
  if (!KNOWN_OPCODES.has(header.opcode)) return reject(CloseCode.ProtocolError, 'the opcode is unknown');
  if (header.payloadLength > MAX_PAYLOAD_BYTES) return reject(CloseCode.MessageTooBig, 'the payload is too large');
  if (isControlFrame(header.opcode)) {
    if (header.payloadLength > MAX_CONTROL_PAYLOAD_BYTES) {
      return reject(CloseCode.ProtocolError, 'a control frame payload is over 125 bytes');
    }
    if (!header.fin) return reject(CloseCode.ProtocolError, 'a control frame is fragmented');
  }

  const end = MASKING_KEY_BYTES + header.payloadLength;
  if (body.length < end) return { status: 'incomplete', needed: data.length - body.length + end };

  const key = body.subarray(0, MASKING_KEY_BYTES);
  const payload = unmask(body.subarray(MASKING_KEY_BYTES, end), key);
  return { status: 'complete', header, payload, rest: body.subarray(end) };
}

const LARGEST_16_BIT_LENGTH = 0xffff;

/**
 * Builds a frame to send to a client: FIN set, unmasked, and the shortest length encoding that fits.
 * Servers must not mask their frames, so there is no masking key.
 */
export function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
  let header: Buffer;
  if (payload.length < LENGTH_IN_16_BITS) {
    header = Buffer.alloc(2);
    header.writeUInt8(payload.length, 1);
  } else if (payload.length <= LARGEST_16_BIT_LENGTH) {
    header = Buffer.alloc(4);
    header.writeUInt8(LENGTH_IN_16_BITS, 1);
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header.writeUInt8(LENGTH_IN_64_BITS, 1);
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  // FIN in the top bit, the RSV bits left at 0, then the opcode. The MASK bit in byte 2 stays 0.
  header.writeUInt8(0b1000_0000 | opcode, 0);
  return Buffer.concat([header, payload]);
}

/** XORs each byte with the key byte at position i mod 4 (RFC 6455 section 5.3). */
function unmask(masked: Buffer, key: Buffer): Buffer {
  const payload = Buffer.from(masked);
  for (let i = 0; i < payload.length; i++) {
    payload[i]! ^= key[i % MASKING_KEY_BYTES]!;
  }
  return payload;
}
