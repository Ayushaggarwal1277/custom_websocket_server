import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { closePayload, parseClosePayload } from '../src/close.ts';

function bytes(hex: string): Buffer {
  return Buffer.from(hex.replaceAll(' ', ''), 'hex');
}

describe('parseClosePayload', () => {
  test('accepts an empty payload, which carries no code', () => {
    assert.deepEqual(parseClosePayload(Buffer.alloc(0)), { status: 'valid', code: undefined, reason: '' });
  });

  test('reads the code in network byte order', () => {
    assert.deepEqual(parseClosePayload(bytes('03 e8')), { status: 'valid', code: 1000, reason: '' });
  });

  test('reads the reason after the code', () => {
    assert.deepEqual(parseClosePayload(Buffer.concat([bytes('03 e9'), Buffer.from('going away')])), {
      status: 'valid',
      code: 1001,
      reason: 'going away',
    });
  });

  test('rejects a payload of one byte, which is too short for a code', () => {
    assert.deepEqual(parseClosePayload(bytes('03')), {
      status: 'rejected',
      code: 1002,
      reason: 'a close frame payload is one byte long',
    });
  });

  for (const code of [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1014, 3000, 4999]) {
    test(`accepts the code ${code}`, () => {
      assert.equal(parseClosePayload(Buffer.from([code >> 8, code & 0xff])).status, 'valid');
    });
  }

  // 1005, 1006 and 1015 only describe a close locally and must never be sent. The rest are unassigned.
  for (const code of [0, 999, 1004, 1005, 1006, 1015, 1016, 2999, 5000]) {
    test(`rejects the code ${code}`, () => {
      assert.deepEqual(parseClosePayload(Buffer.from([code >> 8, code & 0xff])), {
        status: 'rejected',
        code: 1002,
        reason: `the close code ${code} is not allowed`,
      });
    });
  }

  test('rejects a reason that is not valid UTF-8', () => {
    assert.deepEqual(parseClosePayload(bytes('03 e8 ce ba ff')), {
      status: 'rejected',
      code: 1007,
      reason: 'the close reason is not valid UTF-8',
    });
  });
});

describe('closePayload', () => {
  test('writes the code in network byte order', () => {
    assert.deepEqual(closePayload(1000), bytes('03 e8'));
  });

  test('puts the reason after the code', () => {
    assert.deepEqual(closePayload(1002, 'bad'), Buffer.concat([bytes('03 ea'), Buffer.from('bad')]));
  });
});
