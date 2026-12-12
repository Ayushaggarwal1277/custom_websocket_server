import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseHttpRequest } from '../src/http-request.ts';

function parseComplete(text: string) {
  const result = parseHttpRequest(Buffer.from(text, 'latin1'));
  assert.equal(result.status, 'complete');
  return result;
}

describe('parseHttpRequest', () => {
  test('reads the method, path and version', () => {
    const { request } = parseComplete('GET /chat?room=1 HTTP/1.1\r\nHost: localhost\r\n\r\n');

    assert.equal(request.method, 'GET');
    assert.equal(request.path, '/chat?room=1');
    assert.equal(request.version, 'HTTP/1.1');
  });

  test('finds a header however its name was capitalised', () => {
    const { request } = parseComplete('GET / HTTP/1.1\r\nUPGRADE: websocket\r\ncOnNeCtIoN: Upgrade\r\n\r\n');

    assert.equal(request.headers.get('upgrade'), 'websocket');
    assert.equal(request.headers.get('connection'), 'Upgrade');
  });

  test('trims whitespace around a value but keeps colons inside it', () => {
    const { request } = parseComplete('GET / HTTP/1.1\r\nHost: \t localhost:9001 \r\n\r\n');

    assert.equal(request.headers.get('host'), 'localhost:9001');
  });

  test('joins repeated headers with a comma', () => {
    const { request } = parseComplete('GET / HTTP/1.1\r\nConnection: keep-alive\r\nConnection: Upgrade\r\n\r\n');

    assert.equal(request.headers.get('connection'), 'keep-alive, Upgrade');
  });

  test('is incomplete until the blank line arrives', () => {
    const full = Buffer.from('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');

    for (let length = 0; length < full.length; length++) {
      assert.equal(parseHttpRequest(full.subarray(0, length)).status, 'incomplete', `after ${length} bytes`);
    }
    assert.equal(parseHttpRequest(full).status, 'complete');
  });

  test('returns the bytes that follow the request untouched', () => {
    const frame = Buffer.from([0x81, 0x85, 0x37, 0xfa]);
    const result = parseHttpRequest(Buffer.concat([Buffer.from('GET / HTTP/1.1\r\n\r\n'), frame]));

    assert.equal(result.status, 'complete');
    assert.deepEqual([...result.rest], [0x81, 0x85, 0x37, 0xfa]);
  });

  const malformed: [name: string, text: string][] = [
    ['a request line with a missing part', 'GET /\r\n\r\n'],
    ['a request line that is not HTTP', 'GET / FTP/1.1\r\n\r\n'],
    ['a header without a colon', 'GET / HTTP/1.1\r\nHost localhost\r\n\r\n'],
    ['a header without a name', 'GET / HTTP/1.1\r\n: localhost\r\n\r\n'],
    ['a space between a header name and its colon', 'GET / HTTP/1.1\r\nHost : localhost\r\n\r\n'],
    ['a control character in a header value', 'GET / HTTP/1.1\r\nHost: local\x1b[2Jhost\r\n\r\n'],
  ];
  for (const [name, text] of malformed) {
    test(`rejects ${name}`, () => {
      assert.equal(parseHttpRequest(Buffer.from(text, 'latin1')).status, 'malformed');
    });
  }

  test('gives up on a header section that passes 16 KiB without ending', () => {
    const start = 'GET / HTTP/1.1\r\nX: ';
    const atLimit = start + 'a'.repeat(16_384 - start.length);

    assert.equal(parseHttpRequest(Buffer.from(atLimit)).status, 'incomplete');
    assert.equal(parseHttpRequest(Buffer.from(atLimit + 'a')).status, 'malformed');
  });
});
