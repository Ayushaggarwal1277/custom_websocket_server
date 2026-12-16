import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { FrameHeader } from '../src/frame.ts';
import { createMessageAssembler } from '../src/message.ts';

/** A header for an unmasked data frame: only FIN, the opcode and the length matter to the assembler. */
function header(fin: boolean, opcode: number, payload: Buffer): FrameHeader {
  return { fin, rsv: 0, opcode, masked: true, payloadLength: payload.length };
}

/** Feeds each frame to a new assembler and returns every result. */
function assembleAll(frames: [fin: boolean, opcode: number, payload: Buffer][]) {
  const assemble = createMessageAssembler();
  return frames.map(([fin, opcode, payload]) => assemble(header(fin, opcode, payload), payload));
}

describe('createMessageAssembler', () => {
  test('passes an unfragmented message straight through', () => {
    const [result] = assembleAll([[true, 0x1, Buffer.from('Hello')]]);

    assert.deepEqual(result, { status: 'complete', opcode: 0x1, payload: Buffer.from('Hello') });
  });

  test('joins the fragmented "Hello" from RFC 6455 section 5.7', () => {
    const results = assembleAll([
      [false, 0x1, Buffer.from('Hel')],
      [true, 0x0, Buffer.from('lo')],
    ]);

    assert.deepEqual(results, [
      { status: 'partial' },
      { status: 'complete', opcode: 0x1, payload: Buffer.from('Hello') },
    ]);
  });

  test('keeps the opcode of the first fragment, including empty fragments in between', () => {
    const results = assembleAll([
      [false, 0x2, Buffer.from([1, 2])],
      [false, 0x0, Buffer.alloc(0)],
      [false, 0x0, Buffer.from([3])],
      [true, 0x0, Buffer.from([4])],
    ]);

    assert.deepEqual(results.at(-1), { status: 'complete', opcode: 0x2, payload: Buffer.from([1, 2, 3, 4]) });
  });

  test('starts a new message after one completes', () => {
    const results = assembleAll([
      [false, 0x1, Buffer.from('a')],
      [true, 0x0, Buffer.from('b')],
      [false, 0x2, Buffer.from('c')],
      [true, 0x0, Buffer.from('d')],
    ]);

    assert.deepEqual(results.at(-1), { status: 'complete', opcode: 0x2, payload: Buffer.from('cd') });
  });

  test('rejects a continuation frame with no message to continue', () => {
    const [result] = assembleAll([[true, 0x0, Buffer.from('lo')]]);

    assert.equal(result?.status, 'rejected');
  });

  test('rejects a new message that starts before the last one finished', () => {
    const results = assembleAll([
      [false, 0x1, Buffer.from('Hel')],
      [true, 0x1, Buffer.from('Hello')],
    ]);

    assert.equal(results.at(-1)?.status, 'rejected');
  });

  test('rejects a message that grows past 16 MiB across fragments', () => {
    const results = assembleAll([
      [false, 0x2, Buffer.alloc(16 * 1024 * 1024)],
      [true, 0x0, Buffer.alloc(1)],
    ]);

    assert.deepEqual(
      results.map((result) => result.status),
      ['partial', 'rejected'],
    );
  });

  test('accepts a message of exactly 16 MiB across fragments', () => {
    const results = assembleAll([
      [false, 0x2, Buffer.alloc(8 * 1024 * 1024)],
      [true, 0x0, Buffer.alloc(8 * 1024 * 1024)],
    ]);

    assert.equal(results.at(-1)?.status, 'complete');
  });
});
