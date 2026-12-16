import { TextDecoder } from 'node:util';
import { CloseCode, reject, type Rejection } from './close.ts';
import { MAX_PAYLOAD_BYTES, type FrameHeader } from './frame.ts';
import { Opcode } from './opcodes.ts';

export type AssembleResult =
  /** The frame was a fragment, and more are needed to finish the message. */
  | { status: 'partial' }
  | { status: 'complete'; opcode: number; payload: Buffer }
  | Rejection;

/** The message being put together: its opcode comes from the first fragment. */
interface PartialMessage {
  opcode: number;
  fragments: Buffer[];
  length: number;
  /** Checks a text message's UTF-8 one fragment at a time. Binary messages have none. */
  utf8: TextDecoder | undefined;
}

/**
 * Returns a function that takes a connection's data frames one at a time and joins fragments
 * into whole messages (RFC 6455 section 5.4). Control frames must not be passed to it.
 */
export function createMessageAssembler(): (header: FrameHeader, payload: Buffer) => AssembleResult {
  let message: PartialMessage | undefined;

  return (header, payload) => {
    if (header.opcode === Opcode.Continuation) {
      if (!message) return reject(CloseCode.ProtocolError, 'a continuation frame has no message to continue');
    } else {
      if (message) return reject(CloseCode.ProtocolError, 'a new message started before the last one finished');
      const utf8 = header.opcode === Opcode.Text ? new TextDecoder('utf-8', { fatal: true }) : undefined;
      message = { opcode: header.opcode, fragments: [], length: 0, utf8 };
    }

    if (message.utf8 && !continuesValidUtf8(message.utf8, payload, header.fin)) {
      return reject(CloseCode.InvalidPayload, 'a text message is not valid UTF-8');
    }
    message.fragments.push(payload);
    message.length += payload.length;
    if (message.length > MAX_PAYLOAD_BYTES) return reject(CloseCode.MessageTooBig, 'the message is too large');
    if (!header.fin) return { status: 'partial' };

    const { opcode, fragments } = message;
    message = undefined;
    return { status: 'complete', opcode, payload: Buffer.concat(fragments) };
  };
}

/**
 * Feeds the next fragment of a text message to its decoder, and returns false as soon as the bytes so far
 * can't be UTF-8. A character split across fragments is held until the next one. On the last fragment,
 * a character left unfinished fails too.
 */
function continuesValidUtf8(decoder: TextDecoder, fragment: Buffer, last: boolean): boolean {
  try {
    decoder.decode(fragment, { stream: !last });
    return true;
  } catch {
    return false;
  }
}
