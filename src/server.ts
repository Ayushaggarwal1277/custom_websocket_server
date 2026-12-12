import { createServer, type Server, type Socket } from 'node:net';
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

  // TCP is a stream, so the request may arrive in any number of pieces.
  const onData = (chunk: Buffer): void => {
    received = Buffer.concat([received, chunk]);

    const result = parseHttpRequest(received);
    if (result.status === 'incomplete') return;
    socket.off('data', onData);

    log(result.status === 'complete' ? describeRequest(result.request) : 'malformed request');
    // Step 1 only reads requests. Steps 2 and 3 will reply here instead of hanging up.
    socket.end();
  };
  socket.on('data', onData);
}
//what does socket.off on line 24 do and socket.on on line 30 do ?
/*
socket.off('data', onData) removes the 'data' event listener from the socket.
socket.on('data', onData) adds the 'data' event listener to the socket.
explain more about socket.off and socket.on and what is this data event listener and what is the purpose of it in this code snippet ?In Node.js, the `socket` object represents a TCP connection between the server and a client. The `socket.on` and `socket.off` methods are used to manage event listeners for various events that can occur on the socket.

### `socket.on(event, listener)`
- This method is used to register an event listener for a specific event on the socket. 
- In this code snippet, `socket.on('data', onData)` is registering a listener for the 'data' event. 
- The 'data' event is emitted whenever data is received from the client over the TCP connection. When this event occurs, the provided callback function (`onData`) is executed, allowing the server to process the incoming data.

### `socket.off(event, listener)`
- This method is used to remove a previously registered event listener for a specific event on the socket.
- In this code snippet, `socket.off('data', onData)` is removing the 'data' event listener that was previously registered. This is done to prevent the `onData` function from being called again after the request has been fully processed (either successfully or as a malformed request).

### Purpose of the 'data' Event Listener in This Code Snippet
The purpose of the 'data' event listener in this code snippet is to handle incoming data from the client. Since TCP is a stream-based protocol, data can arrive in multiple chunks. The `onData` function accumulates these chunks into a buffer (`received`) and attempts to parse the HTTP request using the `parseHttpRequest` function.

- If the request is incomplete, the function simply returns, allowing more data to be received.
- If the request is complete or malformed, it logs the result and removes the 'data' event listener using `socket.off('data', onData)`. This prevents further processing of incoming data for that particular connection, as the server has already handled the request.

In summary, `socket.on` is used to listen for incoming data, while `socket.off` is used to stop listening once the request has been fully processed.  
*/

function describeRequest({ method, path, version, headers }: HttpRequest): string {
  const headerLines = [...headers].map(([name, value]) => `  ${name}: ${value}`);
  return [`${method} ${path} ${version}`, ...headerLines].join('\n');
}
