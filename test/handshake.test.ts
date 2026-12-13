import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { acceptanceResponse, checkUpgrade } from '../src/handshake.ts';
import type { HttpRequest } from '../src/http-request.ts';

const KEY = 'dGhlIHNhbXBsZSBub25jZQ==';

interface Changes {
  method?: string;
  version?: string;
  /** `undefined` removes the header. */
  headers?: Record<string, string | undefined>;
}

/** A valid upgrade request with the given parts changed. */
function upgradeRequest(changes: Changes = {}): HttpRequest {
  const headers = {
    upgrade: 'websocket',
    connection: 'Upgrade',
    'sec-websocket-version': '13',
    'sec-websocket-key': KEY,
    ...changes.headers,
  };
  return {
    method: changes.method ?? 'GET',
    path: '/',
    version: changes.version ?? 'HTTP/1.1',
    headers: new Map(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  };
}

describe('checkUpgrade', () => {
  test('accepts a valid request and returns its key', () => {
    assert.deepEqual(checkUpgrade(upgradeRequest()), { status: 'accepted', key: KEY });
  });

  const accepted: [name: string, changes: Changes][] = [
    ['header values in any case', { headers: { upgrade: 'WebSocket', connection: 'upgrade' } }],
    ['Connection listing several options, as Firefox sends', { headers: { connection: 'keep-alive, Upgrade' } }],
  ];
  for (const [name, changes] of accepted) {
    test(`accepts ${name}`, () => {
      assert.equal(checkUpgrade(upgradeRequest(changes)).status, 'accepted');
    });
  }

  const rejected: [name: string, code: number, changes: Changes][] = [
    ['a method other than GET', 400, { method: 'POST' }],
    ['HTTP/1.0', 400, { version: 'HTTP/1.0' }],
    ['a missing Upgrade header', 400, { headers: { upgrade: undefined } }],
    ['an upgrade to another protocol', 400, { headers: { upgrade: 'h2c' } }],
    ['a missing Connection header', 400, { headers: { connection: undefined } }],
    ['Connection without the Upgrade option', 400, { headers: { connection: 'keep-alive' } }],
    ['Connection with an option that only contains "upgrade"', 400, { headers: { connection: 'no-upgrade' } }],
    ['a missing version', 400, { headers: { 'sec-websocket-version': undefined } }],
    ['an older version', 426, { headers: { 'sec-websocket-version': '8' } }],
    ['a missing key', 400, { headers: { 'sec-websocket-key': undefined } }],
    ['an empty key', 400, { headers: { 'sec-websocket-key': '' } }],
    ['a key that is not base64', 400, { headers: { 'sec-websocket-key': 'not base64 at all!!!!!==' } }],
    ['a key that is not 16 bytes long', 400, { headers: { 'sec-websocket-key': 'c2hvcnQ=' } }],
  ];
  for (const [name, code, changes] of rejected) {
    test(`rejects ${name} with ${code}`, () => {
      const result = checkUpgrade(upgradeRequest(changes));

      assert.equal(result.status === 'rejected' ? result.code : result.status, code);
    });
  }
});

describe('acceptanceResponse', () => {
  test('proves it read the key, using the example from RFC 6455 section 1.3', () => {
    assert.match(acceptanceResponse(KEY), /\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\n/);
  });

  test('ends at the blank line, because any byte after it would be read as a frame', () => {
    const response = acceptanceResponse(KEY);

    assert.equal(response.indexOf('\r\n\r\n'), response.length - 4);
  });
});
