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

  describe('text messages', () => {
    const hex = (value: string) => Buffer.from(value.replaceAll(' ', ''), 'hex');

    test('accepts valid UTF-8: "κόσμε" in Greek', () => {
      const [result] = assembleAll([[true, 0x1, hex('ce ba e1 bd b9 cf 83 ce bc ce b5')]]);

      assert.equal(result?.status, 'complete');
    });

    test('accepts a character split across two fragments', () => {
      const results = assembleAll([
        [false, 0x1, hex('ce')],
        [true, 0x0, hex('ba')],
      ]);

      assert.deepEqual(results.at(-1), { status: 'complete', opcode: 0x1, payload: hex('ce ba') });
    });

    const invalid: [name: string, bytes: string][] = [
      ['the byte ff, which never appears in UTF-8', 'ce ba ff'],
      ['a message that ends in the middle of a character', 'ce ba ce'],
      ['an overlong encoding of "/"', 'c0 af'],
      ['a UTF-16 surrogate', 'ed a0 80'],
      ['a code point above U+10FFFF', 'f4 90 80 80'],
    ];
    for (const [name, bytes] of invalid) {
      test(`rejects ${name}`, () => {
        const [result] = assembleAll([[true, 0x1, hex(bytes)]]);

        assert.equal(result?.status, 'rejected');
      });
    }

    test('rejects invalid UTF-8 that is split across fragments', () => {
      const results = assembleAll([
        [false, 0x1, hex('ce')],
        [true, 0x0, hex('ff')],
      ]);

      assert.deepEqual(
        results.map((result) => result.status),
        ['partial', 'rejected'],
      );
    });

    test('rejects invalid UTF-8 in the first fragment without waiting for the last', () => {
      const [result] = assembleAll([[false, 0x1, hex('ce ba ff')]]);

      assert.equal(result?.status, 'rejected');
    });

    test('rejects a surrogate as soon as the fragment that makes it invalid arrives', () => {
      const results = assembleAll([
        [false, 0x1, hex('ed')],
        [false, 0x0, hex('a0 80')],
      ]);

      // ed on its own could still start a valid character, such as ed 9f bf.
      assert.deepEqual(
        results.map((result) => result.status),
        ['partial', 'rejected'],
      );
    });

    test('starts each text message with a fresh check', () => {
      const results = assembleAll([
        [false, 0x1, hex('ce')],
        [true, 0x0, hex('ba')],
        [true, 0x1, hex('ce ba')],
      ]);

      assert.equal(results.at(-1)?.status, 'complete');
    });

    test('does not check binary messages', () => {
      const [result] = assembleAll([[true, 0x2, hex('ce ba ff')]]);

      assert.equal(result?.status, 'complete');
    });
  });

  describe('close codes', () => {
    const cases: [name: string, frames: [boolean, number, Buffer][], code: number][] = [
      ['a continuation frame with no message', [[true, 0x0, Buffer.from('lo')]], 1002],
      [
        'a new message before the last one finished',
        [
          [false, 0x1, Buffer.from('Hel')],
          [true, 0x1, Buffer.from('Hello')],
        ],
        1002,
      ],
      [
        'a message over 16 MiB',
        [
          [false, 0x2, Buffer.alloc(16 * 1024 * 1024)],
          [true, 0x0, Buffer.alloc(1)],
        ],
        1009,
      ],
      ['invalid UTF-8', [[true, 0x1, Buffer.from('cebaff', 'hex')]], 1007],
    ];
    for (const [name, frames, code] of cases) {
      test(`rejects ${name} with close code ${code}`, () => {
        const result = assembleAll(frames).at(-1);

        assert.equal(result?.status, 'rejected');
        assert.equal(result?.status === 'rejected' && result.code, code);
      });
    }
  });
});
