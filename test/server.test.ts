import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { text } from 'node:stream/consumers';
import { describe, test, type TestContext } from 'node:test';
import { createWebSocketServer } from '../src/server.ts';

async function startServer(t: TestContext) {
  const logged: string[] = [];
  const server = createWebSocketServer({ log: (line) => logged.push(line) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { port: (server.address() as AddressInfo).port, logged };
}

async function openSocket(t: TestContext, port: number) {
  const socket = connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  socket.setNoDelay(true);
  return socket;
}

describe('server', { timeout: 5_000 }, () => {
  test('logs the request a client sends', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write('GET /chat HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    await text(socket);

    assert.match(logged.join('\n'), /GET \/chat/);
    assert.match(logged.join('\n'), /upgrade: websocket/);
    assert.match(logged.join('\n'), /connection: Upgrade/);
  });

  test('reads a request that arrives in several pieces', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    for (const piece of ['GE', 'T /slow HT', 'TP/1.1\r\nUpg', 'rade: websocket\r\n\r', '\n']) {
      socket.write(piece);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await text(socket);

    assert.match(logged.join('\n'), /GET \/slow/);
    assert.match(logged.join('\n'), /upgrade: websocket/);
  });

  test('completes the handshake and leaves the connection open', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);
    let reply = '';
    let ended = false;
    socket.on('data', (chunk) => (reply += chunk));
    socket.on('end', () => (ended = true));

    socket.write(
      'GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.match(reply, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
    assert.match(reply, /\r\nUpgrade: websocket\r\n/);
    assert.match(reply, /\r\nConnection: Upgrade\r\n/);
    assert.match(reply, /\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\n/);
    assert.equal(ended, false);
  });

  test('answers a plain HTTP request with 400 and closes', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');

    assert.match(await text(socket), /^HTTP\/1\.1 400 Bad Request\r\n/);
  });

  test('answers an unsupported version with 426 and the version it speaks', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(
      'GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Version: 8\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    const reply = await text(socket);

    assert.match(reply, /^HTTP\/1\.1 426 Upgrade Required\r\n/);
    assert.match(reply, /\r\nSec-WebSocket-Version: 13\r\n/);
  });

  test('answers a malformed request with 400', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write('nonsense\r\n\r\n');

    assert.match(await text(socket), /^HTTP\/1\.1 400 Bad Request\r\n/);
  });

  test('delivers the 400 even when the client keeps sending an oversized request', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write('GET / HTTP/1.1\r\nX: ' + 'a'.repeat(1_000_000));

    assert.match(await text(socket), /^HTTP\/1\.1 400 Bad Request\r\n/);
  });

  test('keeps serving after a client disconnects abruptly', async (t) => {
    const { port, logged } = await startServer(t);
    const rude = await openSocket(t, port);
    rude.write('GET /half');
    rude.resetAndDestroy();
    await once(rude, 'close');

    const socket = await openSocket(t, port);
    socket.write('GET /after HTTP/1.1\r\n\r\n');
    await text(socket);

    assert.match(logged.join('\n'), /GET \/after/);
  });
});
