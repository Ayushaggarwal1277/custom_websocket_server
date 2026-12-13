import { createServer, type Server, type Socket } from 'node:net';
import { acceptanceResponse, checkUpgrade, rejectionResponse, type RejectionCode } from './handshake.ts';
import { parseHttpRequest, type HttpRequest } from './http-request.ts';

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
    // Step 4 will read frames here, starting with any bytes in `result.rest`.
  };
  socket.on('data', onData);
}

function describeRequest({ method, path, version, headers }: HttpRequest): string {
  const headerLines = [...headers].map(([name, value]) => `  ${name}: ${value}`);
  return [`${method} ${path} ${version}`, ...headerLines].join('\n');
}
