import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parsePort } from '../src/port.ts';

describe('parsePort', () => {
  test('defaults to 9001', () => {
    assert.equal(parsePort([]), 9001);
  });

  test('reads the port from --port', () => {
    assert.equal(parsePort(['--port', '8080']), 8080);
    assert.equal(parsePort(['--port=8080']), 8080);
  });

  for (const value of ['abc', '', '80.5', '-1', '65536', '8080x']) {
    test(`rejects "${value}" as a port`, () => {
      assert.throws(() => parsePort([`--port=${value}`]), /port/i);
    });
  }
});
