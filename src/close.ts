import { TextDecoder } from 'node:util';

/** The close codes this server sends (RFC 6455 section 7.4.1). */
export const CloseCode = {
  Normal: 1000,
  ProtocolError: 1002,
  InvalidPayload: 1007,
  MessageTooBig: 1009,
} as const;

/** Why a frame, message or close frame can't be accepted, and the close code that says so. */
export interface Rejection {
  status: 'rejected';
  code: number;
  reason: string;
}

export function reject(code: number, reason: string): Rejection {
  return { status: 'rejected', code, reason };
}

export type CloseResult =
  /** `code` is undefined when the close frame had no payload. */
  | { status: 'valid'; code: number | undefined; reason: string }
  | Rejection;

const CODE_BYTES = 2;

/**
 * Reads the payload of a close frame: nothing, or a 2 byte code followed by an optional UTF-8 reason
 * (RFC 6455 section 5.5.1).
 */
export function parseClosePayload(payload: Buffer): CloseResult {
  if (payload.length === 0) return { status: 'valid', code: undefined, reason: '' };
  if (payload.length < CODE_BYTES) return reject(CloseCode.ProtocolError, 'a close frame payload is one byte long');

  const code = payload.readUInt16BE(0);
  if (!isAllowedCode(code)) return reject(CloseCode.ProtocolError, `the close code ${code} is not allowed`);
  try {
    const reason = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(CODE_BYTES));
    return { status: 'valid', code, reason };
  } catch {
    return reject(CloseCode.InvalidPayload, 'the close reason is not valid UTF-8');
  }
}

/**
 * Whether a peer may send this code. 1000 to 2999 are for the protocol: we allow the ones RFC 6455 and the
 * IANA registry define, except 1005, 1006 and 1015, which only describe a close locally. 3000 to 4999 are
 * for libraries and applications.
 */
function isAllowedCode(code: number): boolean {
  if (code >= 3000 && code <= 4999) return true;
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014);
}

/** Builds the payload of a close frame: the code in network byte order, then the reason. */
export function closePayload(code: number, reason = ''): Buffer {
  const codeBytes = Buffer.alloc(CODE_BYTES);
  codeBytes.writeUInt16BE(code);
  return Buffer.concat([codeBytes, Buffer.from(reason)]);
}
