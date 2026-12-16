# Notes

## What do `socket.on` and `socket.off` do in `src/server.ts`?

In Node.js, the `socket` object represents a TCP connection between the server and a client. The `socket.on` and `socket.off` methods are used to manage event listeners for various events that can occur on the socket.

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

## What does `onData(early)` do in `src/server.ts`?

It handles frame bytes that arrived in the same chunk as the upgrade request.

TCP doesn't keep messages apart, so the request and the client's first frame can arrive together:

```
GET / HTTP/1.1 ... \r\n\r\n | 81 85 37 fa 21 3d ...
        the request         | early: the first frame
```

The HTTP parser returns the extra bytes as `rest`, and `readFrames` receives them as `early`. Node has already delivered those bytes, so it won't fire another `data` event for them. We call `onData` ourselves, as if they had just arrived. Without this call, the frame would be lost.

- **Usually `early` is empty**, because clients normally wait for the 101 reply. The parser then returns `incomplete` and nothing happens.
- **`socket.on` comes before `onData(early)`** because `onData` may call `socket.off`. In the other order, `off` would run before there was a listener to remove, and `on` would then add one that should be gone.

## How does `parseFrameHeader` work in `src/frame.ts`?

Example: the "Hello" frame, `81 85 37 fa 21 3d ...`

1. **Wait for 2 bytes.** Every header has at least 2. With fewer, return `incomplete`, and the server tries again when more bytes arrive.
2. **Read the 7 bit length.** `second & 0b0111_1111` drops the MASK bit and keeps the length: `0x85` gives 5.
3. **Read the longer length, if there is one.** 126 means the real length is in the next 2 bytes, and 127 means it is in the next 8. `size` is the length of the header itself: 2, 4 or 10 bytes. `BE` in `readUInt16BE` means big-endian, where the most significant byte comes first.
4. **Refuse lengths that are too big.** Above 2^53 - 1, a JavaScript number is no longer exact, so return `malformed`.
5. **Pick out the other values.** `&` keeps only the bits we want, and `>> 4` moves the RSV bits to the right so they read as a number from 0 to 7.
6. **Return the header and `rest`.** `data.subarray(size)` is everything after the header: the masking key, if there is one, and then the payload.

# Step summaries

## Step 1: Read the HTTP upgrade request

**The need:** A browser can't open a WebSocket directly. It first sends an HTTP request asking to switch protocols. Until the server can read that request, it doesn't know what the client wants and no connection can start.

**What we did:** The server listens on port 9001 (change it with `--port`). It reads the client's HTTP request, parses the method, path and headers, and logs them.

**Why we did it this way:**
- TCP is a stream, so one request can arrive in several chunks. We add each chunk to a buffer and parse again until we find the blank line (`\r\n\r\n`) that ends the headers.
- Header names are case-insensitive, so we store them in lower case. `Upgrade` and `UPGRADE` are then the same key.
- We refuse requests over 16 KiB, so a client can't fill our memory with a request that never ends.

**Where:** `src/http-request.ts`, `src/server.ts`, `src/port.ts`

## Step 2: Refuse bad upgrade requests

**The need:** Anyone can connect to our port: a browser opening a normal page, a script, or an old client. Without a check, we would treat them all as WebSocket clients and send them data they can't read. They also need a clear error, so they know what went wrong.

**What we did:** We check that the request is an HTTP/1.1 `GET` with `Upgrade: websocket`, `Connection: Upgrade`, `Sec-WebSocket-Version: 13` and a valid `Sec-WebSocket-Key`. If not, we send an error and close the connection.

**Why we did it this way:**
- A request that isn't a valid WebSocket upgrade gets `400 Bad Request`.
- A wrong version gets `426 Upgrade Required` instead, with `Sec-WebSocket-Version: 13`. That tells the client which version to retry with.
- `Connection` can hold a list, such as Firefox's `keep-alive, Upgrade`, so we look for `upgrade` in the list instead of comparing the whole value.
- The key must be 16 bytes in base64, which is always 22 characters followed by `==`.

**Where:** `checkUpgrade` and `rejectionResponse` in `src/handshake.ts`

## Step 3: Complete the handshake

**The need:** The client will not send any messages until the server agrees to switch protocols. It also needs proof that it reached a real WebSocket server, not an ordinary HTTP server that replied by accident. Without a correct reply, the client drops the connection.

**What we did:** We answer a valid request with `101 Switching Protocols` and a `Sec-WebSocket-Accept` header, then leave the connection open.

**Why we did it this way:**
- `Sec-WebSocket-Accept` is `base64(SHA-1(key + GUID))`, where the GUID is a fixed value from the RFC. It proves that the server understands WebSocket and is answering this request. It is not encryption or a login.
- The reply must end exactly at the blank line. From then on the connection carries frames, so the client would read any extra byte as part of a frame.
- The client's first frame can arrive together with its request. The parser returns those extra bytes as `rest`, and Step 4 will start reading from them.

**Where:** `acceptanceResponse` in `src/handshake.ts`, called from `src/server.ts`

## Step 4: Decode the frame header

**The need:** After the handshake, everything on the connection is a sequence of frames. To the server they are just bytes, with nothing to show what they mean or where a message ends. Each frame starts with a header that answers this: what kind of frame it is, whether the message is finished, and how long the payload is.

**What we did:** We wrote `parseFrameHeader`, which turns the first 2 to 10 bytes of a frame into FIN, RSV, opcode, MASK and payload length. The server logs the header of the first frame each client sends. For the "Hello" example in the RFC:

```
byte 1:  0x81 = 1 000 0001    FIN=1, RSV=000, opcode=0x1 (text)
byte 2:  0x85 = 1 0000101     MASK=1, length=5
```

**Why we did it this way:**
- Several values share one byte, so we pick each one out with a bit mask. For example, `first & 0b0000_1111` keeps only the opcode.
- The length field has only 7 bits. A value of 0 to 125 is the length itself, 126 means the real length is in the next 2 bytes, and 127 means it is in the next 8 bytes. Small messages keep a tiny header, and large ones are still possible.
- The parser takes a buffer and returns a result, and knows nothing about sockets. That lets us test it with example bytes and no network.
- A header can arrive in pieces, so the parser returns `incomplete` until it has every byte it needs, just like the HTTP parser.
- We refuse lengths above 2^53 - 1, because a JavaScript number can't hold them all exactly. The RFC itself forbids 2^63 and up.

**Not done yet:** We don't read the payload, so we can't tell where the next frame starts. The server ignores everything after the first header until Step 5.

**Where:** `src/frame.ts`, and `readFrames` in `src/server.ts`

## Step 5: Read complete frames and unmask them

**The need:** After Step 4 the server knew how long a message was, but not what it said. It also stopped after one frame, because it couldn't tell where the next one started. To hold a conversation, it has to read every frame in full, however TCP splits them up.

**What we did:** We wrote `parseClientFrame`, which waits for a whole frame, unmasks the payload and returns any bytes left over. The server calls it in a loop, so it reads every frame on the connection and logs the payload. It closes the connection if a frame is unmasked, is too large or has an invalid length.

```
[header: 2-10 bytes] [masking key: 4 bytes] [masked payload] [next frame ...]
```

**Why we did it this way:**
- One TCP chunk can hold part of a frame, one frame, or one and a bit. We keep the bytes in `received`, take off one complete frame at a time, and stop when only part of one is left.
- To unmask, we XOR each payload byte with the key byte at position `i % 4`. XOR undoes itself: the client did `H ^ key` to mask, so doing `^ key` again gives `H` back.
- Masking is not encryption, because the key is sent in the same frame. It stops a malicious web page from choosing the exact bytes sent over the network, which could trick old proxies that mistake them for HTTP.
- The RFC says client frames must be masked, so we close the connection if one isn't. We check this as soon as the header arrives, without waiting for the payload.
- We refuse payloads over 16 MiB. Otherwise a client could claim a huge length and make us store bytes until memory runs out. The limit is our choice, not the RFC's.
- We escape the payload before logging it, so a client can't send control codes to our terminal.

**Not done yet:** We close the TCP connection without sending a close frame, so the client isn't told why. Step 10 adds the proper status codes, such as 1002. The server also doesn't reply to messages until Step 6.

**Where:** `parseClientFrame` in `src/frame.ts`, and `readFrames` in `src/server.ts`

## Step 6: Encode server frames and echo messages

**The need:** Until now the server only listened. It read every frame but never answered, so a client couldn't tell its messages had arrived. To reply, the server has to build frames of its own.

**What we did:** We wrote `encodeServerFrame`, which turns an opcode and a payload into the bytes of a frame. The server now sends every text or binary message back with the same opcode, which makes it an echo server.

```
Hello as a server frame:  81 05 48 65 6c 6c 6f
                          │  │  └─ payload, as it is
                          │  └─ MASK=0, length=5
                          └─ FIN=1, opcode=0x1 (text)
```

**Why we did it this way:**
- Server frames are never masked, so the MASK bit is 0 and there is no masking key. The RFC requires this. Masking protects against a malicious page in a browser, and the server isn't one.
- The encoder picks the shortest length encoding that fits: 7 bits for 0 to 125 bytes, 16 bits up to 65,535 and 64 bits above that. This mirrors what `parseFrameHeader` reads, and a test checks that the parser reads back every frame the encoder builds.
- FIN is always 1, because we send each message as a single frame.
- We echo only text (0x1) and binary (0x2). Ping, pong and close frames are not messages, and sending one back would mean something else to the client. Step 7 answers pings with a pong and Step 10 answers close frames.

**Not done yet:** A message split into fragments comes back wrong: only the first fragment is echoed, as if it were the whole message, and the continuation frames (opcode 0x0) are dropped. Step 8 joins the fragments first. Pings get no pong until Step 7.

**Where:** `encodeServerFrame` in `src/frame.ts`, and `readFrames` in `src/server.ts`

## Step 7: Answer pings

**The need:** A connection can sit quiet for a long time, and neither side can tell whether the other is still there. A client checks by sending a ping. If no pong comes back, it assumes the server is gone and drops the connection.

**What we did:** The server answers every ping (0x9) with a pong (0xA) carrying the same payload, and ignores pongs. It closes the connection on a control frame with a payload over 125 bytes, or one that is fragmented.

```
ping in:  89 85 37 fa 21 3d 7f 9f 4d 51 58   (masked, "Hello")
pong out: 8a 05 48 65 6c 6c 6f               (unmasked, "Hello")
```

**Why we did it this way:**
- The pong carries the ping's payload unchanged, so the client can match each pong to its ping. websocat, for example, puts a counter in the payload and uses it to measure the round trip.
- A pong we didn't ask for gets no reply. We never send pings, so every pong is unsolicited. The RFC allows a client to send one as a heartbeat that needs no answer.
- Control frames (opcodes 0x8 to 0xF) must be at most 125 bytes and never fragmented. That way one can always slip in between the fragments of a long message, which Step 8 relies on. We check this from the header, like the mask, without waiting for the payload.
- Replies now go through a `reply` function with one `switch`, so the server's answer to each opcode is in one place.

**Not done yet:** An oversized or fragmented control frame closes the TCP connection without a close frame. Step 10 adds status code 1002.

**Where:** `isControlFrame` and `parseClientFrame` in `src/frame.ts`, and `reply` in `src/server.ts`

## Step 8: Reassemble fragmented messages

**The need:** A client doesn't have to send a message in one frame. It can split it into fragments, for example when it starts sending before it knows the full length. Until now, the server echoed the first fragment as if it were the whole message and dropped the rest.

**What we did:** We wrote a message assembler that joins the fragments and hands back whole messages. The server echoes a message only once its last fragment has arrived. Pings that arrive between fragments are answered straight away.

```
01 83 ... "Hel"   FIN=0, text          → partial, wait
89 84 ... "ping"  FIN=1, ping          → answer with a pong now
80 82 ... "lo"    FIN=1, continuation  → complete: echo "Hello" as one text frame
```

**Why we did it this way:**
- The message's opcode comes from the first fragment. Continuation frames have opcode 0x0, so the assembler remembers whether the message is text or binary.
- Control frames bypass the assembler. They can arrive in the middle of a message, and a client waiting for a pong shouldn't have to wait for a large message to finish.
- Only one message can be in progress at a time. A continuation frame with no message to continue, or a new text or binary frame before the last fragment, breaks the RFC's rules, so we close the connection.
- The 16 MiB limit now applies to the whole message too. Otherwise a client could get around the per-frame limit by sending small fragments forever.
- We now also reject unknown opcodes, such as 0x3. Before this step the server ignored them, but the assembler would have treated one as the start of a message and echoed it.
- Like the frame parser, the assembler knows nothing about sockets. It takes a header and a payload and returns `partial`, `complete` or `rejected`, so it is tested without a network.

**Not done yet:** We don't check that text messages are valid UTF-8 (Step 9), and the RSV bits aren't checked. Errors still close the TCP connection without a close frame (Step 10).

**Where:** `createMessageAssembler` in `src/message.ts`, the opcode check in `src/frame.ts`, and `readFrames` in `src/server.ts`

## Step 9: Validate UTF-8 in text messages

**The need:** A text message promises the receiver a string. If its bytes aren't valid UTF-8, the receiver can't turn them into text without guessing or losing data. The RFC says to close the connection instead of passing broken text along.

**What we did:** When a text message is complete, the assembler checks that the whole message is valid UTF-8. If it isn't, the server closes the connection. Binary messages are not checked.

```
ce ba e1 bd b9 cf 83 ce bc ce b5   "κόσμε"   valid, echoed
ce ba ff                           ff never appears in UTF-8, so the connection closes
ce | ba                            one character split across two fragments: valid once joined
```

**Why we did it this way:**
- In UTF-8 a character takes 1 to 4 bytes, and a fragment boundary can fall in the middle of one. A fragment on its own can look broken when the message is fine, so we check the message only once it is whole.
- Checking whole messages needs no extra state. The cost is that a bad byte in the first fragment is only found when the last one arrives, but the 16 MiB limit caps how much we hold before we check. Checking fragment by fragment, while tracking a split character, would find it sooner.
- Node's `isUtf8` checks the strict rules as well as the obvious ones. The tests show it rejects overlong encodings (`c0 af` for "/"), UTF-16 surrogates (`ed a0 80`) and code points above U+10FFFF (`f4 90 80 80`). A loose checker that accepts these can let one string mean two different things.
- Binary messages carry any bytes, so `ff` is fine there.

**Not done yet:** The connection closes without a close frame, so the client isn't told why. Step 10 sends code 1007.

**Where:** the end of `createMessageAssembler` in `src/message.ts`

## Improvement: Check UTF-8 one fragment at a time

**The need:** Step 9 checked a text message only once it was whole. A client could put a bad byte in the first fragment and then keep sending fragments up to 16 MiB, and the server would store all of it before noticing.

**What we did:** Each text message gets its own `TextDecoder` in strict (`fatal`) mode. Every fragment goes through it as it arrives, so the server closes the connection at the first fragment that can't be UTF-8.

```
ce ff | 61 | 62      rejected at fragment 1, not 3
ce | ba              accepted: the decoder holds ce until ba arrives
ed | a0 80           rejected at fragment 2: ed alone could still start ed 9f bf
ce ba | ce           rejected at the last fragment: a character is left unfinished
```

**Why we did it this way:**
- `decode(fragment, { stream: true })` keeps the bytes of a character split across fragments and finishes it with the next one. This is what made checking whole messages necessary before.
- On the last fragment we call `decode` without `stream`. That tells the decoder nothing more is coming, so a character left unfinished fails.
- The decoder builds a string we throw away. A hand-written byte-by-byte checker would avoid that, but it is about 40 lines of tricky code for little gain.
- `TextDecoder` is imported from `node:util` because, with our TypeScript settings, the global one can't be used as a type.

**Where:** `createMessageAssembler` and `continuesValidUtf8` in `src/message.ts`

## Improvement: Stop copying a large frame on every chunk

**The need:** `readFrames` joined each new chunk onto everything received before it with `Buffer.concat`. That copies all the bytes so far, every time. A 16 MiB frame arriving in 64 KiB chunks is 256 chunks, so the server copied about 2 GiB to read 16 MiB. The work grows with the square of the frame size, so one client sending large frames could keep the CPU busy.

**What we did:** Once a frame's header has arrived, `parseClientFrame` reports how many bytes the whole frame takes (`needed`). `readFrames` keeps new chunks in a list with a running count, and joins and parses them only when the count reaches `needed`.

```
before: chunk 1 → join, parse    chunk 2 → join, parse   ...  chunk 256 → join, parse   (256 copies)
after:  chunk 1 → join, parse: needs 16 MiB    chunks 2-255 → wait    chunk 256 → join, parse   (2 copies)
```

| 16 MiB frame in 64 KiB writes | before | after |
|---|---|---|
| time until the echo arrives | about 650 ms | about 110 ms |

**Why we did it this way:**
- Only the header tells us the frame's length, so until it arrives (at most 14 bytes) we still join and parse every chunk. That is cheap, because there are only a few bytes.
- `parseClientFrame` still knows nothing about sockets. It only adds a number to its answer, so the frame tests check it with no network.
- The fragment list in the assembler already copied each byte once, so it didn't need this.

**Not done yet:** After a frame, the bytes left over are a view into the joined buffer, which keeps the whole buffer in memory. The next improvement fixes this.

**Where:** the `needed` field in `parseClientFrame` (`src/frame.ts`), and `onData` in `readFrames` (`src/server.ts`)

## Improvement: Free a large frame once it is read

**The need:** After a frame was read, the bytes left over (`rest`) were a view into the buffer that held the frame. A view is only a window: it shares that buffer's memory, so while the view exists the whole buffer stays in memory. A client could send a 16 MiB frame plus one byte of the next frame, then go quiet, and the server kept all 16 MiB for that connection. Many such clients could use up the server's memory.

**What we did:** When only part of a frame is left, we copy those bytes into a new buffer of their own with `Buffer.from(received)`. Nothing then points into the joined buffer, so the garbage collector can free it.

```
joined buffer: [ 16 MiB frame ........................ | 82 ]
before:  leftover = view of [82]  → keeps the whole buffer alive
after:   leftover = copy of [82]  → 1 byte, and the joined buffer can be freed
```

**Why we did it this way:**
- The copy is small: at most the start of the next frame, never more than one chunk. When no frame was read in a round, the copy is of a few header bytes.
- The test runs the server in the test process, sends a 16 MiB frame plus one byte, and measures `process.memoryUsage().arrayBuffers` after forcing garbage collection. Without the fix it holds exactly 16.0 MiB. Forcing garbage collection needs Node's `--expose-gc` flag, so `npm test` now passes it.
- The benchmark is unchanged at about 105 ms.

**Where:** `onData` in `readFrames` (`src/server.ts`), and the `test` script in `package.json`

## Step 10: The closing handshake

**The need:** Until now the server ended a connection by simply closing TCP. The client couldn't tell a clean goodbye from a crash, or learn what it did wrong. When a client wanted to leave, the server ignored its close frame, so clients such as Node's `WebSocket` waited for an answer that never came.

**What we did:**
- When a client sends a close frame, the server answers with a close frame carrying the same status code, then closes TCP. Anything the client sends after its close frame is ignored.
- Every error now sends a close frame with a status code and the reason before the connection closes.
- When a client disappears without a close frame, the server logs `client disconnected without a close frame (1006)`.

| Status code | Meaning | When we send it |
|---|---|---|
| 1000 | normal closure | the client closed without a code |
| 1002 | protocol error | unmasked frame, unknown opcode, bad length, invalid control frame, wrong fragment order, bad close frame |
| 1007 | invalid payload data | text or a close reason that isn't valid UTF-8 |
| 1009 | message too big | a frame or message over 16 MiB |
| (any) | the client's own code | echoed back when the client closes |

```
client: 88 82 37 fa 21 3d 34 12   close, masked, code 03 e8 (1000)
server: 88 02 03 e8               close, code 1000, then TCP closes
```

**Why we did it this way:**
- A close frame's payload is empty, or a 2 byte code followed by an optional UTF-8 reason. One byte is too short for a code, so it is a protocol error.
- Some codes must never be sent. 1005 ("no code") and 1006 ("closed without a close frame") only describe what happened locally, and 1015 is for TLS failures. We answer those, and codes no one has assigned, with 1002. We accept 1000 to 1003, 1007 to 1014 (1012 to 1014 were added to the IANA registry after RFC 6455) and 3000 to 4999, which are for libraries and applications.
- We echo the client's code but not its reason. The code is what tells the client its close was understood.
- `socket.end(closeFrame)` sends the close frame and then closes TCP. The RFC asks the server to be the one that closes TCP, so the client isn't left holding a socket in its closing state.
- We log the client's reason through `inspect`, which escapes control characters, for the same reason we escape payloads.
- A client that is killed, or that loses its network, never sends a close frame. TCP just ends, or is reset if the process dies. websocat behaves this way on Ctrl+C: it exits at once without a close frame, so the server logs 1006. Sending EOF (Ctrl+D, or the end of piped input) makes websocat send a close frame, and the server logs `client closed with no code`. Before, the server logged nothing, or only `connection error: read ECONNRESET`. Now the socket's `close` event logs it with 1006, the RFC's code for a connection that closed without a close frame. 1006 only ever appears in logs: it must never be sent, which is why `parseClosePayload` rejects it. A `closing` flag, set when we send our close frame, keeps a normal close from being reported this way.
- Every rejection now carries its code. `reject(code, reason)` in `src/close.ts` builds them, so each check in the parsers stays one line.

**Where:** `src/close.ts`, the codes in `src/frame.ts` and `src/message.ts`, and `close`, `fail` and the close frame handling in `readFrames` (`src/server.ts`)
