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

  test('closes the connection on a malformed request', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write('nonsense\r\n\r\n');
    await text(socket);

    assert.match(logged.join('\n'), /malformed/i);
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
