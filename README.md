# websocket-server

A WebSocket server written from scratch on Node's raw TCP sockets, following [RFC 6455](https://www.rfc-editor.org/rfc/rfc6455). It doesn't use a WebSocket library: the HTTP upgrade, frame parsing, masking, fragmentation, UTF-8 validation and the closing handshake are all implemented here. It has no runtime dependencies.

![Node.js 22.18+](https://img.shields.io/badge/node-%E2%89%A522.18-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![RFC 6455](https://img.shields.io/badge/protocol-RFC%206455-555)
![Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)

The server echoes every text and binary message back to the client. The echo is deliberately simple: the point of the project is the protocol underneath it. The project was built in ten steps, listed in [`PLAN.md`](PLAN.md). [`NOTES.md`](NOTES.md) explains each step: what it was needed for, what was built, and why it was built that way.

---

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [Trying it out](#trying-it-out)
- [Architecture](#architecture)
- [How the protocol works](#how-the-protocol-works)
- [Design decisions](#design-decisions)
- [Testing](#testing)
- [Project layout](#project-layout)
- [Limitations](#limitations)
- [References](#references)

---

## Features

| Area | What the server does |
|---|---|
| **Opening handshake** | Parses the HTTP upgrade request, checks it against RFC 6455 section 4.2.1, and answers with `101 Switching Protocols` and the correct `Sec-WebSocket-Accept`. A bad request gets `400`, and a wrong protocol version gets `426` with the supported version. |
| **Frames** | Decodes FIN, RSV, opcode, MASK and all three payload length encodings (7, 16 and 64 bit), and unmasks client payloads. Encodes unmasked server frames using the shortest length encoding that fits. |
| **Streaming** | Reads frames however TCP splits them: one byte at a time, or several frames in one chunk. |
| **Echo** | Sends every text (`0x1`) and binary (`0x2`) message back with the same opcode. |
| **Ping and pong** | Answers every ping with a pong carrying the same payload, and ignores unsolicited pongs. |
| **Fragmentation** | Joins fragmented messages back together, and answers control frames that arrive between fragments straight away. |
| **UTF-8** | Checks text messages as each fragment arrives, so invalid UTF-8 is caught at the first bad fragment. A character split across fragments is still accepted. |
| **Closing handshake** | Answers a close frame with the same status code, and sends the right close code before closing on any error. A client that disappears without a close frame is logged as `1006`. |
| **Limits** | 16 KiB for the HTTP request, 16 MiB for a frame or a whole message, and 125 bytes for control frames. |
| **Safe logging** | Payloads and close reasons are escaped before they are logged, so a client can't put terminal control codes into the server's log. |

---

## Quick start

**Requirements:** Node.js **22.18 or newer**. Node runs the TypeScript sources directly by stripping the types, so there is no build step.

```bash
npm install        # dev dependencies only: TypeScript and Node's type definitions, used by the type check
npm start          # listens on port 9001
```

To choose another port:

```bash
node src/main.ts --port 8080
```

| Script | What it does |
|---|---|
| `npm start` | Starts the server |
| `npm test` | Runs every unit and integration test |
| `npm run typecheck` | Type-checks `src` and `test` with `tsc`, without writing any files |

---

## Trying it out

### With websocat

[websocat](https://github.com/vi/websocat) is a command-line WebSocket client.

```bash
websocat ws://localhost:9001/
```

Type a line and press Enter, and the same line comes back. To end the session with a proper closing handshake, press **Ctrl+D**, which ends the input. **Ctrl+C** kills websocat without sending a close frame, so the server logs it as a disconnect (`1006`).

To test the larger length encodings, send a message over 125 bytes and one over 65,535 bytes:

```bash
(head -c 200 /dev/zero | tr '\0' 'a'; echo) | websocat -n1 ws://localhost:9001/ | wc -c                 # 201
(head -c 70000 /dev/zero | tr '\0' 'a'; echo) | websocat -n1 -B 100000 ws://localhost:9001/ | wc -c     # 70001
```

To send binary data:

```bash
printf '\x00\x01\xff\x80\x0a' | websocat -n1 --binary ws://localhost:9001/ | od -An -tx1               # 00 01 ff 80 0a
```

To send a ping every second and print each pong's round trip time:

```bash
websocat -v --ping-interval 1 --ping-timeout 3 ws://localhost:9001/
```

### With the WebSocket client built into Node or a browser

```js
const ws = new WebSocket('ws://localhost:9001/');
ws.onopen = () => {
  ws.send('hello');                              // text
  ws.send(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));   // binary
};
ws.onmessage = (event) => console.log('echo:', event.data);
ws.onclose = (event) => console.log('closed', event.code, 'clean:', event.wasClean);
// Later: ws.close(4000, 'done') logs "closed 4000 clean: true"
```

### What the server logs

A websocat session that sends `hello` and then reaches the end of its input (Ctrl+D, or piped input running out):

```
Listening on port 9001
GET / HTTP/1.1
  host: localhost:9001
  connection: Upgrade
  upgrade: websocket
  sec-websocket-version: 13
  sec-websocket-key: hdzM5+R/yFviKeEcGAnm5Q==
handshake complete
frame: FIN=1 RSV=000 opcode=0x1 MASK=1 length=6 payload='hello\n'
frame: FIN=1 RSV=000 opcode=0x8 MASK=1 length=0 payload=<Buffer >
client closed with no code
```

An error close looks like `closing with 1002: client frames must be masked`. A vanished client looks like `client disconnected without a close frame (1006)`.

---

## Architecture

Every connection goes through two phases. While the HTTP upgrade is in progress, `handleConnection` reads the request. Once the server sends `101`, `readFrames` takes over the socket, and from then on every byte belongs to a frame.

```mermaid
flowchart TD
    TCP[TCP chunks from node:net] --> HC

    subgraph HC [handleConnection: HTTP phase]
        H1[buffer chunks] --> H2[parseHttpRequest]
        H2 -->|incomplete| H1
        H2 -->|complete| H3[checkUpgrade]
        H3 -->|rejected| H4[400 or 426, then close]
        H3 -->|accepted| H5[101 Switching Protocols]
    end

    H5 -->|bytes after the request| RF

    subgraph RF [readFrames: WebSocket phase]
        R1[wait until 'needed' bytes have arrived] --> R2[parseClientFrame]
        R2 -->|incomplete| R1
        R2 -->|rejected| X[close frame with code, then TCP close]
        R2 -->|complete| R3{opcode}
        R3 -->|close| C1[parseClosePayload]
        C1 -->|valid| C2[echo the close code, then TCP close]
        C1 -->|rejected| X
        R3 -->|ping or pong| P1[ping: pong with the same payload. pong: ignore]
        R3 -->|text, binary or continuation| A1[message assembler]
        A1 -->|partial| R2
        A1 -->|rejected| X
        A1 -->|complete| E1[echo with the same opcode]
    end
```

**The parsers know nothing about sockets.** `parseHttpRequest`, `checkUpgrade`, `parseFrameHeader`, `parseClientFrame`, the message assembler and `parseClosePayload` each take bytes or values and return a result. That result is a tagged union, such as `incomplete | complete | rejected`, so every protocol rule can be tested with example bytes and no network. Only `src/server.ts` touches sockets.

| Module | Responsibility |
|---|---|
| [`src/main.ts`](src/main.ts) | Entry point: reads `--port` and starts listening |
| [`src/port.ts`](src/port.ts) | Parses and validates the `--port` argument |
| [`src/http-request.ts`](src/http-request.ts) | Parses the HTTP upgrade request: request line, headers and the bytes that follow it |
| [`src/handshake.ts`](src/handshake.ts) | Validates the upgrade and builds the `101`, `400` and `426` responses |
| [`src/frame.ts`](src/frame.ts) | Decodes frame headers, reads and unmasks client frames, and encodes server frames |
| [`src/message.ts`](src/message.ts) | Joins fragments into messages and checks UTF-8 one fragment at a time |
| [`src/close.ts`](src/close.ts) | Close codes, close payload parsing and building, and the `reject(code, reason)` helper |
| [`src/opcodes.ts`](src/opcodes.ts) | The opcode constants |
| [`src/server.ts`](src/server.ts) | Connects everything to the socket: buffering, replies, closing and logging |

---

## How the protocol works

### 1. The opening handshake

A WebSocket connection starts as an HTTP request:

```http
GET / HTTP/1.1
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Version: 13
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==
```

The server proves that it understands WebSocket by hashing the key with a GUID fixed by the RFC:

```
Sec-WebSocket-Accept = base64( SHA-1( key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11" ) )
                     = s3pPLMBiTxaQ9kYGzzhZRbK+xOo=          (the RFC's own example)
```

The `101 Switching Protocols` response ends at the blank line. Every byte after it is part of a frame, so the server's reply must not contain a single extra byte. Clients may also send their first frame in the same chunk as the request, so the HTTP parser hands any bytes after the request to the frame reader.

### 2. The frame format

```
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-------+-+-------------+-------------------------------+
|F|R|R|R| opcode|M| Payload len |    Extended payload length    |
|I|S|S|S|  (4)  |A|     (7)     |            (16/64)            |
|N|V|V|V|       |S|             |  (if payload len == 126/127)  |
| |1|2|3|       |K|             |                               |
+-+-+-+-+-------+-+-------------+ - - - - - - - - - - - - - - - +
|     Extended payload length continued, if payload len == 127  |
+ - - - - - - - - - - - - - - - +-------------------------------+
|                               | Masking key, if MASK set to 1 |
+-------------------------------+-------------------------------+
| Masking key (continued)       |          Payload Data         |
+-------------------------------- - - - - - - - - - - - - - - - +
```

| 7 bit length | Actual length |
|---|---|
| 0–125 | that value |
| 126 | the next **2** bytes, big-endian |
| 127 | the next **8** bytes, big-endian |

The RFC's "Hello" example, sent by a client:

```
81 85 37 fa 21 3d 7f 9f 4d 51 58
│  │  └─ key ────┘ └─ masked ──┘
│  └─ 1000 0101: MASK=1, length 5
└──── 1000 0001: FIN=1, opcode 1 (text)
```

### 3. Masking

Every frame from a client is masked: each payload byte is XORed with the masking key byte at position `i mod 4`.

```
7f ^ 37 = 48 'H'    9f ^ fa = 65 'e'    4d ^ 21 = 6c 'l'    51 ^ 3d = 6c 'l'    58 ^ 37 = 6f 'o'
```

Masking is not encryption, because the key travels in the same frame. It stops a malicious web page from choosing the exact bytes that cross the network, which could otherwise trick an old proxy into treating them as HTTP. The server rejects an unmasked client frame, and never masks its own frames.

### 4. Fragmentation and control frames

A message can be split into fragments. The first fragment carries the opcode and has FIN=0, and the fragments after it are continuations (`0x0`). The last one has FIN=1. Control frames (close, ping, pong) are at most 125 bytes, are never fragmented, and may arrive **between** fragments. The server answers them at once without losing the message it is joining:

```
01 83 … "Hel"   FIN=0 text           → partial, keep it
89 84 … "ping"  ping                 → send the pong right away
80 82 … "lo"    FIN=1 continuation   → complete: echo "Hello" as one frame
```

### 5. UTF-8

Text messages must be valid UTF-8. Each text message gets its own strict, streaming `TextDecoder`, and every fragment goes through it as it arrives. A character split across fragments (`ce` | `ba`) is held until the next fragment completes it, and invalid bytes are rejected as soon as they arrive. Overlong encodings, UTF-16 surrogates and code points above U+10FFFF are rejected too.

### 6. The closing handshake

```
client                                   server
  │── close 1000 (masked) ─────────────▶│  log "client closed with 1000"
  │◀──────────── close 1000 (88 02 03 e8)│  stop reading
  │◀───────────────────────── TCP FIN ───│
```

| Code | Meaning | Sent when |
|---|---|---|
| 1000 | Normal closure | The client closed without a code |
| 1002 | Protocol error | Unmasked frame, unknown opcode, bad length, invalid control frame, wrong fragment order, invalid close frame |
| 1007 | Invalid payload data | A text message or close reason that isn't valid UTF-8 |
| 1009 | Message too big | A frame or message over 16 MiB |
| *the client's code* | — | Echoed back when the client closes |
| 1006 | Closed without a close frame | **Never sent.** Logged when a client vanishes |

A close payload is either empty, or a 2 byte code followed by an optional UTF-8 reason. The server accepts the codes peers may send: 1000–1003, 1007–1014 and 3000–4999. It rejects 1005, 1006 and 1015, which only describe a close locally, and unassigned codes, with 1002.

---

## Design decisions

**Reject a frame as soon as its header shows a problem.** An unmasked frame, an unknown opcode, an oversized payload or an invalid control frame is rejected from the header alone. The server never waits for a payload it will refuse.

**Copy each byte once.** TCP delivers a large frame in many chunks. Joining every chunk onto the bytes before it copies everything again each time, so a 16 MiB frame in 64 KiB chunks meant copying about 2 GiB. Once the header has arrived, `parseClientFrame` reports how many bytes the frame needs, and `readFrames` waits until that many have arrived before joining them once.

| 16 MiB frame sent in 64 KiB writes, until the echo arrives | Time |
|---|---|
| Joining every chunk | about 650 ms |
| Joining once when the frame is complete | about 110 ms |

*Measured on a development machine over localhost. The numbers depend on the machine.*

**Don't let a small view keep a large buffer alive.** After a frame is read, the bytes left over are copied into their own buffer instead of kept as a view into the joined buffer. A view would keep the whole joined buffer in memory. Without the copy, a 16 MiB frame followed by one byte of the next frame kept 16 MiB in memory until more data arrived. A test measures this with forced garbage collection.

**Check UTF-8 as fragments arrive.** Checking only the joined message would let a client send 16 MiB after an invalid first byte before being stopped.

**Limit everything a client controls.** The HTTP request is limited to 16 KiB, a frame or message to 16 MiB, and a control frame to 125 bytes. Without these limits, a client could make the server store bytes until it runs out of memory.

**One shape for every error.** Each check returns `reject(code, reason)`. The server handles all of them the same way: log the reason, send a close frame with the code and reason, and close TCP.

---

## Testing

```bash
npm test             # node --expose-gc --test, all test files
npm run typecheck    # tsc in strict mode, with noUncheckedIndexedAccess
```

The tests use Node's built-in test runner. There are two kinds:

- **Unit tests** feed exact bytes, many of them the RFC's own examples, to the parsers. They cover every payload length encoding and its edge values (125, 126, 65,535, 65,536), headers that arrive one byte at a time, masking, every rejection with its close code, fragment order, strict UTF-8 including split characters, and close payload validation.
- **Integration tests** start a real server on a random port and talk to it over TCP. They cover the handshake, frames split across TCP chunks, echoes of every size, ping and pong between fragments, error closes, the closing handshake, abrupt disconnects, and a memory test that needs `--expose-gc`.

Tests that passed on their first run were checked by temporarily breaking the code they protect. For example, removing the UTF-8 check makes the invalid-UTF-8 test fail, and keeping a view of the leftover bytes makes the memory test report 16 MiB still held.

---

## Project layout

```
websocket_server/
├── src/
│   ├── main.ts            entry point
│   ├── port.ts            --port option
│   ├── http-request.ts    HTTP request parser
│   ├── handshake.ts       upgrade validation and responses
│   ├── frame.ts           frame decoding and encoding
│   ├── message.ts         fragment assembly and UTF-8 checking
│   ├── close.ts           close codes and close payloads
│   ├── opcodes.ts         opcode constants
│   └── server.ts          socket handling
├── test/                  one test file per module
├── PLAN.md                the ten build steps
├── NOTES.md               what each step needed, did, and why
├── package.json
└── tsconfig.json
```

---

## Limitations

This is a learning project that follows the protocol closely. It isn't a production server. These are not implemented:

- **TLS (`wss://`).** Run it behind a proxy that handles TLS if it needs to be reachable securely.
- **Extensions** such as `permessage-deflate`. No extension is ever negotiated. The RSV bits must therefore be zero, but the server doesn't check them yet.
- **Subprotocols** (`Sec-WebSocket-Protocol`) and **`Origin` checks.**
- **Server-sent pings.** The server answers pings but doesn't send its own, so a client that vanishes without TCP noticing isn't detected.
- **Broadcasting.** Each connection only echoes its own messages.
- **Configurable limits.** The size limits are constants in the source.

---

## References

- [RFC 6455: The WebSocket Protocol](https://www.rfc-editor.org/rfc/rfc6455)
- [IANA WebSocket Close Code Number Registry](https://www.iana.org/assignments/websocket/websocket.xhtml#close-code-number)
- [WHATWG Encoding Standard: UTF-8 decoder](https://encoding.spec.whatwg.org/#utf-8-decoder)
