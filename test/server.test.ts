import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { buffer, text } from 'node:stream/consumers';
import { describe, test, type TestContext } from 'node:test';
import { closePayload } from '../src/close.ts';
import { encodeServerFrame } from '../src/frame.ts';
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

const UPGRADE_REQUEST =
  'GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
  'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

/** The masked "Hello" text frame from RFC 6455 section 5.7. */
const HELLO_FRAME = Buffer.from('818537fa213d7f9f4d5158', 'hex');
const HELLO_LOG = "frame: FIN=1 RSV=000 opcode=0x1 MASK=1 length=5 payload='Hello'";

/** Builds the frame a client would send: the server's encoding, plus the MASK bit and a masking key. */
function maskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const unmasked = encodeServerFrame(opcode, payload);
  const header = Buffer.from(unmasked.subarray(0, unmasked.length - payload.length));
  if (!fin) header[0]! &= 0b0111_1111;
  header[1]! |= 0b1000_0000;
  const key = Buffer.from('37fa213d', 'hex');
  return Buffer.concat([header, key, payload.map((byte, i) => byte ^ key[i % 4]!)]);
}

/** The unmasked close frame the server sends. */
function closeFrame(code: number, reason = ''): Buffer {
  return encodeServerFrame(0x8, closePayload(code, reason));
}

/** Reads from the socket until at least `byteCount` bytes have arrived. Fails if that takes over a second. */
async function receive(socket: Socket, byteCount: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const [chunk] of on(socket, 'data', { signal: AbortSignal.timeout(1_000) })) {
    chunks.push(chunk);
    length += chunk.length;
    if (length >= byteCount) break;
  }
  return Buffer.concat(chunks);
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

    socket.write(UPGRADE_REQUEST);
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.match(reply, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
    assert.match(reply, /\r\nUpgrade: websocket\r\n/);
    assert.match(reply, /\r\nConnection: Upgrade\r\n/);
    assert.match(reply, /\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\n/);
    assert.equal(ended, false);
  });

  test('logs a frame sent after the handshake', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(HELLO_FRAME);
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(logged.at(-1), HELLO_LOG);
  });

  test('reads a frame that arrives together with the request', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(Buffer.concat([Buffer.from(UPGRADE_REQUEST), HELLO_FRAME]));
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(logged.at(-1), HELLO_LOG);
  });

  test('reads a frame that arrives one byte at a time', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    for (const byte of HELLO_FRAME) {
      socket.write(Buffer.from([byte]));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(logged.at(-1), HELLO_LOG);
  });

  test('reads every frame when one chunk holds one and a bit', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(Buffer.concat([HELLO_FRAME, HELLO_FRAME, HELLO_FRAME.subarray(0, 4)]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(logged.slice(-2), [HELLO_LOG, HELLO_LOG]);

    socket.write(HELLO_FRAME.subarray(4));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(logged.slice(-3), [HELLO_LOG, HELLO_LOG, HELLO_LOG]);
  });

  test('echoes a large frame that arrives in many pieces', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);
    const payload = Buffer.alloc(1024 * 1024, 'a');
    const frame = maskedFrame(0x2, payload);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    for (let start = 0; start < frame.length; start += 4096) socket.write(frame.subarray(start, start + 4096));
    const expected = encodeServerFrame(0x2, payload);

    assert.deepEqual(await receive(socket, expected.length), expected);
  });

  test('frees a large frame once it is read, even when part of the next frame is left over', async (t) => {
    const gc = globalThis.gc;
    assert.ok(gc, 'the tests must run with --expose-gc');
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);
    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');

    gc();
    const before = process.memoryUsage().arrayBuffers;
    const payloadLength = 16 * 1024 * 1024;
    // The large frame, then the first byte of the next one, which keeps the server waiting for more.
    let frame: Buffer | undefined = Buffer.concat([maskedFrame(0x2, Buffer.alloc(payloadLength)), Buffer.from([0x82])]);
    socket.write(frame);
    frame = undefined;
    const echoLength = (await receive(socket, payloadLength + 10)).length;
    // Buffers are freed by the garbage collector, sometimes only on a second pass after the event loop turns.
    await new Promise((resolve) => setImmediate(resolve));
    gc();
    gc();
    const held = process.memoryUsage().arrayBuffers - before;

    assert.equal(echoLength, payloadLength + 10);
    assert.ok(held < 4 * 1024 * 1024, `${(held / 1024 / 1024).toFixed(1)} MiB is still held after the frame was read`);
  });

  test('escapes control characters in the payload it logs', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    // A key of zeros leaves the payload as it is: ESC [ 2 J, which clears a terminal.
    socket.write(Buffer.from('8184000000001b5b324a', 'hex'));
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.match(logged.at(-1) ?? '', /payload='\\x1B\[2J'$/);
  });

  test('echoes a text message back unmasked', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(HELLO_FRAME);

    assert.deepEqual(await receive(socket, 7), Buffer.from('810548656c6c6f', 'hex'));
  });

  test('echoes a binary message with the binary opcode', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x2, Buffer.from('0001ff800a', 'hex')));

    assert.deepEqual(await receive(socket, 7), Buffer.from('82050001ff800a', 'hex'));
  });

  for (const payloadLength of [200, 70_000]) {
    test(`echoes a message of ${payloadLength} bytes`, async (t) => {
      const { port } = await startServer(t);
      const socket = await openSocket(t, port);
      const payload = Buffer.alloc(payloadLength, 'a');

      socket.write(UPGRADE_REQUEST);
      await once(socket, 'data');
      socket.write(maskedFrame(0x1, payload));
      const expected = encodeServerFrame(0x1, payload);

      assert.deepEqual(await receive(socket, expected.length), expected);
    });
  }

  test('answers a ping with a pong that carries the same payload', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(Buffer.from('898537fa213d7f9f4d5158', 'hex'));

    assert.deepEqual(await receive(socket, 7), Buffer.from('8a0548656c6c6f', 'hex'));
  });

  test('answers a ping with no payload', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x9, Buffer.alloc(0)));

    assert.deepEqual(await receive(socket, 2), Buffer.from('8a00', 'hex'));
  });

  test('ignores a pong it did not ask for', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    // If the pong got a reply, it would arrive before the echo of the text frame that follows it.
    socket.write(Buffer.concat([maskedFrame(0xa, Buffer.from('ping?')), HELLO_FRAME]));

    assert.deepEqual(await receive(socket, 7), Buffer.from('810548656c6c6f', 'hex'));
  });

  test('closes with 1002 on a ping with a payload over 125 bytes', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x9, Buffer.alloc(126)));

    assert.deepEqual(await buffer(socket), closeFrame(1002, 'a control frame payload is over 125 bytes'));
    assert.equal(logged.at(-1), 'closing with 1002: a control frame payload is over 125 bytes');
  });

  test('echoes a fragmented message as one message', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x1, Buffer.from('Hel'), false));
    socket.write(maskedFrame(0x0, Buffer.from('lo')));

    assert.deepEqual(await receive(socket, 7), Buffer.from('810548656c6c6f', 'hex'));
  });

  test('answers a ping between fragments, then echoes the whole message', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x1, Buffer.from('Hel'), false));
    socket.write(maskedFrame(0x9, Buffer.from('ping')));
    socket.write(maskedFrame(0x0, Buffer.from('lo')));

    const pong = Buffer.from('8a0470696e67', 'hex');
    const echo = Buffer.from('810548656c6c6f', 'hex');
    assert.deepEqual(await receive(socket, pong.length + echo.length), Buffer.concat([pong, echo]));
  });

  test('closes with 1002 on a continuation frame with no message to continue', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x0, Buffer.from('lo')));

    assert.deepEqual(await buffer(socket), closeFrame(1002, 'a continuation frame has no message to continue'));
    assert.equal(logged.at(-1), 'closing with 1002: a continuation frame has no message to continue');
  });

  test('echoes a text message in valid UTF-8', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);
    const kosme = Buffer.from('cebae1bdb9cf83cebcceb5', 'hex');

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x1, kosme));

    assert.deepEqual(await receive(socket, 13), encodeServerFrame(0x1, kosme));
  });

  test('echoes a character that is split across two fragments', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x1, Buffer.from('ce', 'hex'), false));
    socket.write(maskedFrame(0x0, Buffer.from('ba', 'hex')));

    assert.deepEqual(await receive(socket, 4), Buffer.from('8102ceba', 'hex'));
  });

  test('closes with 1007 on a text message that is not valid UTF-8', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x1, Buffer.from('cebaff', 'hex')));

    assert.deepEqual(await buffer(socket), closeFrame(1007, 'a text message is not valid UTF-8'));
    assert.equal(logged.at(-1), 'closing with 1007: a text message is not valid UTF-8');
  });

  test('closes with 1002 on an unmasked frame and ignores what follows it', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(Buffer.concat([Buffer.from('810548656c6c6f', 'hex'), HELLO_FRAME]));

    assert.deepEqual(await buffer(socket), closeFrame(1002, 'client frames must be masked'));
    assert.equal(logged.at(-1), 'closing with 1002: client frames must be masked');
  });

  test('answers a close frame with the same code, then closes the connection', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x8, Buffer.from('03e8', 'hex')));

    assert.deepEqual(await buffer(socket), Buffer.from('880203e8', 'hex'));
    assert.equal(logged.at(-1), 'client closed with 1000');
  });

  test('answers a close frame with no payload with 1000', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x8, Buffer.alloc(0)));

    assert.deepEqual(await buffer(socket), closeFrame(1000));
    assert.equal(logged.at(-1), 'client closed with no code');
  });

  test('echoes the code of a close frame but not its reason', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x8, closePayload(1001, 'going away')));

    assert.deepEqual(await buffer(socket), closeFrame(1001));
    assert.equal(logged.at(-1), "client closed with 1001: 'going away'");
  });

  test('ignores frames that follow a close frame', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(Buffer.concat([maskedFrame(0x8, closePayload(1000)), HELLO_FRAME]));

    assert.deepEqual(await buffer(socket), closeFrame(1000));
  });

  test('closes with 1002 on a close frame with a code that must not be sent', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x8, closePayload(1005)));

    assert.deepEqual(await buffer(socket), closeFrame(1002, 'the close code 1005 is not allowed'));
    assert.equal(logged.at(-1), 'closing with 1002: the close code 1005 is not allowed');
  });

  test('closes with 1007 on a close frame whose reason is not valid UTF-8', async (t) => {
    const { port } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x8, Buffer.from('03e8cebaff', 'hex')));

    assert.deepEqual(await buffer(socket), closeFrame(1007, 'the close reason is not valid UTF-8'));
  });

  test('logs a client that disconnects without a close frame', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.end();
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(logged.at(-1), 'client disconnected without a close frame (1006)');
  });

  test('logs a client whose connection is reset, as when its process is killed', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.resetAndDestroy();
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(logged.at(-1), 'client disconnected without a close frame (1006)');
  });

  test('does not report a closing handshake as a disconnect', async (t) => {
    const { port, logged } = await startServer(t);
    const socket = await openSocket(t, port);

    socket.write(UPGRADE_REQUEST);
    await once(socket, 'data');
    socket.write(maskedFrame(0x8, closePayload(1000)));
    await buffer(socket);
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(logged.at(-1), 'client closed with 1000');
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
