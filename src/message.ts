import { isUtf8 } from 'node:buffer';
import { MAX_PAYLOAD_BYTES, type FrameHeader } from './frame.ts';
import { Opcode } from './opcodes.ts';

export type AssembleResult =
  /** The frame was a fragment, and more are needed to finish the message. */
  | { status: 'partial' }
  | { status: 'complete'; opcode: number; payload: Buffer }
  | { status: 'rejected'; reason: string };

/** The message being put together: its opcode comes from the first fragment. */
interface PartialMessage {
  opcode: number;
  fragments: Buffer[];
  length: number;
}

/**
 * Returns a function that takes a connection's data frames one at a time and joins fragments
 * into whole messages (RFC 6455 section 5.4). Control frames must not be passed to it.
 */
export function createMessageAssembler(): (header: FrameHeader, payload: Buffer) => AssembleResult {
  let message: PartialMessage | undefined;

  return (header, payload) => {
    if (header.opcode === Opcode.Continuation) {
      if (!message) return { status: 'rejected', reason: 'a continuation frame has no message to continue' };
    } else {
      if (message) return { status: 'rejected', reason: 'a new message started before the last one finished' };
      message = { opcode: header.opcode, fragments: [], length: 0 };
    }

    message.fragments.push(payload);
    message.length += payload.length;
    if (message.length > MAX_PAYLOAD_BYTES) return { status: 'rejected', reason: 'the message is too large' };
    if (!header.fin) return { status: 'partial' };

    const { opcode, fragments } = message;
    message = undefined;
    const whole = Buffer.concat(fragments);
    // Checked only once the message is whole, because a character can be split across fragments.
    if (opcode === Opcode.Text && !isUtf8(whole)) {
      return { status: 'rejected', reason: 'a text message is not valid UTF-8' };
    }
    return { status: 'complete', opcode, payload: whole };
  };
}
