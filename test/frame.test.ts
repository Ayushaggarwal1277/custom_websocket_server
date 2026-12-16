import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { encodeServerFrame, parseClientFrame, parseFrameHeader } from '../src/frame.ts';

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

describe('parseClientFrame', () => {
  /** The masked "Hello" text frame from RFC 6455 section 5.7. */
  const HELLO = '81 85 37 fa 21 3d 7f 9f 4d 51 58';

  function parseCompleteFrame(hex: string) {
    const result = parseClientFrame(bytes(hex));
    assert.equal(result.status, 'complete');
    return result;
  }

  test('unmasks the payload', () => {
    const { header, payload, rest } = parseCompleteFrame(HELLO);

    assert.equal(payload.toString(), 'Hello');
    assert.equal(header.opcode, 0x1);
    assert.equal(rest.length, 0);
  });

  test('finds the masking key after a 16 bit length', () => {
    const { payload } = parseCompleteFrame(`82 fe 00 7e 01 02 03 04 ${'00'.repeat(126)}`);

    assert.equal(payload.length, 126);
    assert.deepEqual(payload.subarray(0, 5), bytes('01 02 03 04 01'));
  });

  test('accepts an empty payload', () => {
    assert.equal(parseCompleteFrame('81 80 37 fa 21 3d').payload.length, 0);
  });

  test('is incomplete until the last byte of the payload arrives', () => {
    const full = bytes(HELLO);

    for (let length = 0; length < full.length; length++) {
      assert.equal(parseClientFrame(full.subarray(0, length)).status, 'incomplete', `after ${length} bytes`);
    }
    assert.equal(parseClientFrame(full).status, 'complete');
  });

  test('says how many bytes the frame needs once the header has arrived', () => {
    const full = bytes(HELLO);

    assert.deepEqual(parseClientFrame(full.subarray(0, 2)), { status: 'incomplete', needed: 11 });
    assert.deepEqual(parseClientFrame(full.subarray(0, 10)), { status: 'incomplete', needed: 11 });
  });

  test('counts a 16 bit length field in the bytes needed', () => {
    assert.deepEqual(parseClientFrame(bytes('82 fe 00 7e')), { status: 'incomplete', needed: 4 + 4 + 126 });
  });

  test('cannot say how many bytes are needed before the header has arrived', () => {
    assert.deepEqual(parseClientFrame(bytes('82')), { status: 'incomplete' });
    assert.deepEqual(parseClientFrame(bytes('82 fe 00')), { status: 'incomplete' });
  });

  test('leaves the bytes of the next frame alone', () => {
    const { payload, rest } = parseCompleteFrame(`${HELLO} 82 80 01`);

    assert.equal(payload.toString(), 'Hello');
    assert.deepEqual(rest, bytes('82 80 01'));
  });

  test('does not change the bytes it was given', () => {
    const data = bytes(HELLO);
    parseClientFrame(data);

    assert.deepEqual(data, bytes(HELLO));
  });

  // 1002 is a protocol error and 1009 a message too big to handle (RFC 6455 section 7.4.1).
  const rejected: [name: string, hex: string, code: number][] = [
    ['an unmasked frame without waiting for its payload', '81 05', 1002],
    ['a malformed length', '82 ff 80 00 00 00 00 00 00 00', 1002],
    ['a payload over 16 MiB without waiting for it', '82 ff 00 00 00 00 01 00 00 01', 1009],
    ['a ping with a payload over 125 bytes without waiting for it', '89 fe 00 7e', 1002],
    ['a close frame with a payload over 125 bytes without waiting for it', '88 fe 00 7e', 1002],
    ['a fragmented ping', '09 80 37 fa 21 3d', 1002],
    ['an unknown data opcode', '83 80 37 fa 21 3d', 1002],
    ['an unknown control opcode', '8b 80 37 fa 21 3d', 1002],
  ];
  for (const [name, hex, code] of rejected) {
    test(`rejects ${name} with close code ${code}`, () => {
      const result = parseClientFrame(bytes(hex));

      assert.equal(result.status, 'rejected');
      assert.equal(result.status === 'rejected' && result.code, code);
    });
  }

  test('accepts a ping with a payload of exactly 125 bytes', () => {
    assert.equal(parseCompleteFrame(`89 fd 37 fa 21 3d ${'00'.repeat(125)}`).payload.length, 125);
  });

  test('waits for a payload of exactly 16 MiB', () => {
    assert.equal(parseClientFrame(bytes('82 ff 00 00 00 00 01 00 00 00')).status, 'incomplete');
  });
});

describe('encodeServerFrame', () => {
  test('encodes the unmasked "Hello" frame from RFC 6455 section 5.7', () => {
    assert.deepEqual(encodeServerFrame(0x1, Buffer.from('Hello')), bytes('81 05 48 65 6c 6c 6f'));
  });

  test('keeps the opcode it is given', () => {
    assert.deepEqual(encodeServerFrame(0x2, bytes('00 ff')), bytes('82 02 00 ff'));
  });

  test('encodes an empty payload', () => {
    assert.deepEqual(encodeServerFrame(0x1, Buffer.alloc(0)), bytes('81 00'));
  });

  const lengths: [name: string, payloadLength: number, header: string][] = [
    ['the largest 7 bit length', 125, '82 7d'],
    ['the smallest 16 bit length', 126, '82 7e 00 7e'],
    ['the largest 16 bit length', 65_535, '82 7e ff ff'],
    ['the smallest 64 bit length', 65_536, '82 7f 00 00 00 00 00 01 00 00'],
  ];
  for (const [name, payloadLength, header] of lengths) {
    test(`uses ${name} for a payload of ${payloadLength} bytes`, () => {
      const payload = Buffer.alloc(payloadLength, 0xab);
      const frame = encodeServerFrame(0x2, payload);

      assert.deepEqual(frame.subarray(0, bytes(header).length), bytes(header));
      assert.deepEqual(frame.subarray(bytes(header).length), payload);
    });
  }

  test('produces frames that parseFrameHeader reads back', () => {
    for (const payloadLength of [0, 5, 125, 126, 300, 65_535, 65_536, 70_000]) {
      const result = parseFrameHeader(encodeServerFrame(0x1, Buffer.alloc(payloadLength)));

      assert.equal(result.status, 'complete');
      assert.deepEqual(result.header, { fin: true, rsv: 0, opcode: 0x1, masked: false, payloadLength });
      assert.equal(result.rest.length, payloadLength);
    }
  });
});
