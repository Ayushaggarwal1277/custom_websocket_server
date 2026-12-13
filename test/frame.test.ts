import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseFrameHeader } from '../src/frame.ts';

function bytes(hex: string): Buffer {
  return Buffer.from(hex.replaceAll(' ', ''), 'hex');
}

function parseComplete(hex: string) {
  const result = parseFrameHeader(bytes(hex));
  assert.equal(result.status, 'complete');
  return result;
}

describe('parseFrameHeader', () => {
  test('reads the masked "Hello" frame from RFC 6455 section 5.7', () => {
    const { header } = parseComplete('81 85 37 fa 21 3d 7f 9f 4d 51 58');

    assert.deepEqual(header, { fin: true, rsv: 0, opcode: 0x1, masked: true, payloadLength: 5 });
  });

  test('reads the unmasked first fragment from RFC 6455 section 5.7', () => {
    const { header } = parseComplete('01 03 48 65 6c');

    assert.deepEqual(header, { fin: false, rsv: 0, opcode: 0x1, masked: false, payloadLength: 3 });
  });

  test('keeps the reserved bits apart from FIN and the opcode', () => {
    assert.deepEqual(parseComplete('42 00').header, {
      fin: false,
      rsv: 0b100,
      opcode: 0x2,
      masked: false,
      payloadLength: 0,
    });
    assert.equal(parseComplete('9a 00').header.rsv, 0b001);
  });

  test('returns the bytes that follow the header untouched', () => {
    const { rest } = parseComplete('81 85 37 fa 21 3d 7f 9f 4d 51 58');

    assert.deepEqual(rest, bytes('37 fa 21 3d 7f 9f 4d 51 58'));
  });

  const lengths: [name: string, hex: string, payloadLength: number][] = [
    ['the largest 7 bit length', '82 7d', 125],
    ['the smallest 16 bit length', '82 7e 00 7e', 126],
    ['a 16 bit length of 256', '82 7e 01 00', 256],
    ['the largest 16 bit length', '82 7e ff ff', 65_535],
    ['a 64 bit length of 65536', '82 7f 00 00 00 00 00 01 00 00', 65_536],
    ['a 64 bit length that needs more than 32 bits', '82 7f 00 00 00 01 00 00 00 00', 4_294_967_296],
  ];
  for (const [name, hex, payloadLength] of lengths) {
    test(`reads ${name}`, () => {
      const { header, rest } = parseComplete(`${hex} aa bb`);

      assert.equal(header.payloadLength, payloadLength);
      assert.deepEqual(rest, bytes('aa bb'));
    });
  }

  for (const hex of ['82 05', '82 7e 01 00', '82 7f 00 00 00 00 00 01 00 00']) {
    test(`is incomplete until every byte of ${hex} arrives`, () => {
      const full = bytes(hex);

      for (let length = 0; length < full.length; length++) {
        assert.equal(parseFrameHeader(full.subarray(0, length)).status, 'incomplete', `after ${length} bytes`);
      }
      assert.equal(parseFrameHeader(full).status, 'complete');
    });
  }

  const malformed: [name: string, hex: string][] = [
    ['a 64 bit length with its top bit set, which the RFC forbids', '82 7f 80 00 00 00 00 00 00 00'],
    ['a length too large for a JavaScript number to hold exactly', '82 7f 00 20 00 00 00 00 00 00'],
  ];
  for (const [name, hex] of malformed) {
    test(`rejects ${name}`, () => {
      assert.equal(parseFrameHeader(bytes(hex)).status, 'malformed');
    });
  }
});
