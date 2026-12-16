import { createServer, type Server, type Socket } from 'node:net';
import { inspect } from 'node:util';
import { CloseCode, closePayload, parseClosePayload, type Rejection } from './close.ts';
import { encodeServerFrame, isControlFrame, parseClientFrame, type FrameHeader } from './frame.ts';
import { acceptanceResponse, checkUpgrade, rejectionResponse, type RejectionCode } from './handshake.ts';
import { parseHttpRequest, type HttpRequest } from './http-request.ts';
import { createMessageAssembler } from './message.ts';
import { Opcode } from './opcodes.ts';

export interface ServerOptions {
  log: (line: string) => void;
}

export function createWebSocketServer({ log }: ServerOptions): Server {
  return createServer((socket) => handleConnection(socket, log));
}

function handleConnection(socket: Socket, log: ServerOptions['log']): void {
  let received: Buffer = Buffer.alloc(0);

  // Without this listener, a client that drops its connection would crash the server.
  socket.on('error', (error) => log(`connection error: ${error.message}`));

  const refuse = (code: RejectionCode, reason: string): void => {
    log(`refused with ${code}: ${reason}`);
    socket.end(rejectionResponse(code, reason));
  };

  // TCP is a stream, so the request may arrive in any number of pieces.
  const onData = (chunk: Buffer): void => {
    received = Buffer.concat([received, chunk]);

    const result = parseHttpRequest(received);
    if (result.status === 'incomplete') return;
    socket.off('data', onData);

    if (result.status === 'malformed') {
      refuse(400, 'The request is not valid HTTP');
      return;
    }
    log(describeRequest(result.request));

    const upgrade = checkUpgrade(result.request);
    if (upgrade.status === 'rejected') {
      refuse(upgrade.code, upgrade.reason);
      return;
    }
    socket.write(acceptanceResponse(upgrade.key));
    log('handshake complete');
    readFrames(socket, result.rest, log);
  };
  socket.on('data', onData);
}

/** Takes over the connection once the handshake is done. `early` is any bytes that came with the request. */
function readFrames(socket: Socket, early: Buffer, log: ServerOptions['log']): void {
  // Joining every chunk onto the bytes before it would copy a large frame again and again. Instead the
  // chunks wait here, and are joined once there are enough bytes to finish the frame at the front.
  let chunks: Buffer[] = [];
  let buffered = 0;
  /** How many bytes the frame at the front takes, once its header has arrived. Until then, 0. */
  let needed = 0;
  const assemble = createMessageAssembler();

  /** Set once we send a close frame, so the end of the connection isn't reported as a disconnect. */
  let closing = false;

  // Sends a close frame, then closes the TCP connection. Nothing the client sends after it is read.
  const close = (code: number, reason = ''): void => {
    closing = true;
    socket.off('data', onData);
    socket.end(encodeServerFrame(Opcode.Close, closePayload(code, reason)));
  };

  const fail = ({ code, reason }: Rejection): void => {
    log(`closing with ${code}: ${reason}`);
    close(code, reason);
  };

  const onData = (chunk: Buffer): void => {
    chunks.push(chunk);
    buffered += chunk.length;
    if (buffered < needed) return;
    let received: Buffer = Buffer.concat(chunks, buffered);

    // One chunk can hold several frames, so keep going until only part of one is left.
    while (true) {
      const result = parseClientFrame(received);
      if (result.status === 'incomplete') {
        // `received` may be a view into the joined buffer, which would keep the frames already read in
        // memory. Copying the few bytes left over lets that buffer be freed.
        chunks = [Buffer.from(received)];
        buffered = received.length;
        needed = result.needed ?? 0;
        return;
      }
      if (result.status === 'rejected') {
        fail(result);
        return;
      }

      const { header, payload, rest } = result;
      log(describeFrame(header, payload));
      received = rest;

      if (header.opcode === Opcode.Close) {
        const clientClose = parseClosePayload(payload);
        if (clientClose.status === 'rejected') {
          fail(clientClose);
        } else {
          log(describeClose(clientClose.code, clientClose.reason));
          // Echo the client's code. With no code, 1000 says the close was normal.
          close(clientClose.code ?? CloseCode.Normal);
        }
        return;
      }
      // Control frames can arrive between the fragments of a message, so answer them at once.
      if (isControlFrame(header.opcode)) {
        answerControlFrame(socket, header.opcode, payload);
        continue;
      }
      const message = assemble(header, payload);
      if (message.status === 'rejected') {
        fail(message);
        return;
      }
      if (message.status === 'complete') socket.write(encodeServerFrame(message.opcode, message.payload));
    }
  };
  socket.on('data', onData);
  // A client that is killed, or loses its network, never sends a close frame. TCP just ends or is reset.
  socket.on('close', () => {
    if (!closing) log('client disconnected without a close frame (1006)');
  });
  onData(early);
}

/** Answers pings. A pong needs no answer, since we never send pings. */
function answerControlFrame(socket: Socket, opcode: number, payload: Buffer): void {
  if (opcode === Opcode.Ping) socket.write(encodeServerFrame(Opcode.Pong, payload));
}

function describeClose(code: number | undefined, reason: string): string {
  if (code === undefined) return 'client closed with no code';
  // The reason comes from the client, so `inspect` escapes any control characters in it.
  return reason ? `client closed with ${code}: ${inspect(reason)}` : `client closed with ${code}`;
}

function describeFrame({ fin, rsv, opcode, masked, payloadLength }: FrameHeader, payload: Buffer): string {
  return [
    `frame: FIN=${Number(fin)}`,
    `RSV=${rsv.toString(2).padStart(3, '0')}`,
    `opcode=0x${opcode.toString(16)}`,
    `MASK=${Number(masked)}`,
    `length=${payloadLength}`,
    // `inspect` escapes control characters and shortens long payloads.
    `payload=${inspect(opcode === Opcode.Text ? payload.toString() : payload, { maxStringLength: 100 })}`,
  ].join(' ');
}

function describeRequest({ method, path, version, headers }: HttpRequest): string {
  const headerLines = [...headers].map(([name, value]) => `  ${name}: ${value}`);
  return [`${method} ${path} ${version}`, ...headerLines].join('\n');
}
