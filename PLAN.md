The Challenge - Building Your Own WebSocket Server
In this challenge you’re going to build a WebSocket server that speaks the actual WebSocket protocol, so you can test it with real clients such as a browser or websocat. Your server will accept connections, perform the opening handshake, decode and encode binary frames, handle pings, fragmented messages and the closing handshake, and finally broadcast messages between many connected clients.

You’ll learn how to handle TCP connections and handle protocols that use them.

Step Zero
In this introductory step you’re going to set your environment up ready to begin developing and testing your solution.

Choose your target platform and programming language. I’d encourage you to pick a tech stack that you’re comfortable with for both network programming (we’re building a server) and test-driven development (TDD). You’ll be working with raw bytes and bits a lot, so consider that when you pick. You should use your language’s standard library for TCP sockets, hashing and base64 encoding. I suggest you don’t use a WebSocket library, as that would rather defeat the point.

Before you start coding, read through the parts of RFC 6455 that matter most to us. Section 1.3 covers the opening handshake, section 5.2 describes the base framing protocol and section 5.5 covers control frames. It’s a readable RFC, and the diagrams of the frame layout will be your best friend.

Next, install some tools to test with:

websocat, a command line WebSocket client. You can usually install it with your package manager, for example brew install websocat.

curl, which we’ll use to poke at the handshake.

Docker, which we’ll use at the end to run the Autobahn conformance tests.

Finally, note down the opcodes you’ll need. You’ll use them throughout the challenge:

0x0  continuation frame
0x1  text frame
0x2  binary frame
0x8  close
0x9  ping
0xA  pong
​
Step 1
In this step your goal is to listen for TCP connections and read an HTTP upgrade request.

Your server should listen on a configurable port, defaulting to 9001. When a client connects, it should read the HTTP/1.1 request the client sends and parse the method, the path and the headers. Remember that header names are case-insensitive.

At this stage you don’t need to reply with anything meaningful. Print what you received so you can see it.

Testing: Start your server and send it an HTTP request with curl:

curl -i -H "Upgrade: websocket" -H "Connection: Upgrade" http://localhost:9001/
​
Your server should show that it received a GET request for / with the Upgrade and Connection headers.

Step 2
In this step your goal is to validate the upgrade request and reject bad ones.

A valid WebSocket upgrade request is a GET that includes all of the following:

Upgrade: websocket

Connection: Upgrade

Sec-WebSocket-Version: 13

a Sec-WebSocket-Key header

If any of these are missing or invalid, reply with HTTP/1.1 400 Bad Request and close the connection.

There is one special case. If the client sends a Sec-WebSocket-Version other than 13, the right reply is HTTP/1.1 426 Upgrade Required with a Sec-WebSocket-Version: 13 header, which tells the client which version your server supports.

Testing: Using curl:

curl -i http://localhost:9001/
​
This is a plain HTTP request, so you should get a 400 Bad Request response. Now try a request with an unsupported version:

curl -i -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 8" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" <http://localhost:9001/>
​
You should get 426 Upgrade Required and a Sec-WebSocket-Version: 13 header in the response.

Step 3
In this step your goal is to complete the opening handshake.

When the request is valid, your server must prove it understands the WebSocket protocol. It does this by replying with HTTP/1.1 101 Switching Protocols, with Upgrade: websocket and Connection: Upgrade headers, and a Sec-WebSocket-Accept header.

The value of Sec-WebSocket-Accept is calculated from the client’s Sec-WebSocket-Key. Take the key exactly as the client sent it, add the fixed GUID 258EAFA5-E914-47DA-95CA-C5AB0DC85B11 to the end, calculate the SHA-1 hash of the result, and encode the hash with base64. Section 1.3 of the RFC walks through an example.

After sending the reply, the connection is no longer HTTP. Leave it open, ready for frames.

Testing: The RFC gives us a worked example. With the key dGhlIHNhbXBsZSBub25jZQ== you should calculate the accept value s3pPLMBiTxaQ9kYGzzhZRbK+xOo=.

Try it for real:

curl -i -N -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" http://localhost:9001/
​
You should see a 101 Switching Protocols response including Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=. You can also try websocat ws://localhost:9001/. It should connect without complaining, though nothing will happen yet.

Step 4
In this step your goal is to decode the header of a WebSocket frame.

Once the handshake is done, everything on the connection is a sequence of frames. Every frame starts with a header that tells you:

the FIN bit, which says whether this is the final frame of a message

the three RSV bits, which are reserved for extensions

the opcode, which says what kind of frame it is

the MASK bit, which says whether the payload is masked

the payload length

The payload length is the tricky part. It’s encoded in one of three ways. If the 7 bit length field is 0 to 125, that is the length. If it’s 126, the real length follows in the next 2 bytes. If it’s 127, the real length follows in the next 8 bytes. Multi-byte values are in network byte order (big-endian).

For this step, parse a frame header from the connection and print what you find. Design your frame parser so it’s easy to test without a network connection.

Testing: This step is ideal for TDD. Write unit tests using the example bytes from section 5.7 of the RFC:

81 85 37 fa 21 3d 7f 9f 4d 51 58      (masked text frame containing "Hello")
​
This should decode to FIN set, opcode 0x1, masked, length 5. Add tests for the other length encodings:

82 7e 01 00 ...      (binary frame, 16 bit length of 256)
82 7f 00 00 00 00 00 01 00 00 ...    (binary frame, 64 bit length of 65536)
​
Step 5
In this step your goal is to read complete frames from the stream, unmask their payloads and reject unmasked client frames.

TCP is a stream. A single read can return part of a frame, a frame or one and a bit frames. Your server needs to read exactly the number of bytes each frame needs, however many reads that takes. Handling this is where any people make mistakes.

Frames sent by clients always have the MASK bit set and carry a 4 byte masking key after the length. To get the real payload, XOR each payload byte with the masking key byte at position i mod 4.

The RFC requires that all client frames are masked. If your server receives an unmasked frame from a client, it should close the connection with status code 1002 (protocol error). We’ll look at how to close properly in a later step, so for now just close the TCP connection.

Testing: Unit test your unmasking with the RFC example above. The payload bytes 7f 9f 4d 51 58 with the key 37 fa 21 3d should unmask to Hello.

Next, test your read logic by feeding your parser the same frame one byte at a time. It should produce the same result as when it receives all the bytes at once.

Step 6
In this step your goal is to encode server frames and echo messages back to the client.

Frames from the server to the client are not masked, so the MASK bit is zero and there is no masking key. Build a frame encoder that takes an opcode and payload and produces the bytes to send, choosing the correct length encoding (7 bit, 16 bit or 64 bit) for the payload size.

Then make your server an echo server. Whenever it receives a text (0x1) or binary (0x2) message it should send the same payload back with the same opcode.

Testing: Unit test the encoder against the RFC example. An unmasked text frame containing Hello should be:

81 05 48 65 6c 6c 6f
​
Then use websocat to try it out:

websocat ws://localhost:9001/
​
Type a line and press enter. You should see the same line echoed back. Also test the larger length encodings by sending a long message. This will generate a message over 125 bytes and then over 65,535 bytes:

(head -c 200 /dev/zero | tr '\0' 'a'; echo) | websocat -n1 ws://localhost:9001/ | wc -c
(head -c 70000 /dev/zero | tr '\0' 'a'; echo) | websocat -n1 -B 100000 ws://localhost:9001/ | wc -c
​
You should see 201 and 70001, which is the number of characters sent plus the newline that websocat adds when it prints each message. The -n1 flags tell websocat to send one message and not send a close frame, and -B 100000 raises its own message size limit, which is 65,536 bytes by default and would otherwise split the second message in two.

Step 7
In this step your goal is to respond to ping frames.

A ping frame (0x9) is a way for one end to check that the other is still there. When your server receives a ping, it must reply with a pong frame (0xA) with exactly the same payload. If it receives a pong that it didn’t ask for, it should simply ignore it.

Control frames are always short. Their payload can be at most 125 bytes.

Testing: Write a test that opens a connection, sends the masked ping frame 89 85 37 fa 21 3d 7f 9f 4d 51 58 and expects 8a 05 48 65 6c 6c 6f (an unmasked pong with the payload Hello) in reply. Also check that sending an unsolicited pong (opcode 0xA) does not produce any reply.

Step 8
In this step your goal is to reassemble fragmented messages.

A message doesn’t have to fit in one frame. A sender can split it into fragments: the first frame has the real opcode (text or binary) and FIN set to 0, followed by zero or more continuation frames (opcode 0x0) with FIN set to 0, and finally a continuation frame with FIN set to 1. Your server should join the payloads together and treat the result as one message, so your echo server will echo the whole message back.

There’s a twist. Control frames such as pings can be injected between the fragments of a message. Your server must handle those immediately, replying with a pong for instance, without losing track of the message it was assembling.

Testing: Using the examples from section 5.4 of the RFC, send these two masked frames. The first is a text frame with FIN clear containing Hel, and the second is a continuation frame with FIN set containing lo. Your server should echo back a single text message containing Hello.

Then send the first fragment, then a ping, then the final fragment. You should get a pong for the ping, followed by the echoed Hello message once the final fragment arrives.

Step 9
In this step your goal is to validate that text messages are valid UTF-8.

The RFC says that text messages must contain valid UTF-8. If your server receives a text message that does not, it should close the connection with status code 1007 (invalid frame payload data).

Be careful with fragmented messages. A multi-byte character can be split across two fragments, so the message must be validated as a whole, or you must validate incrementally while tracking partial characters. Binary messages don’t need any validation.

Testing: Send a text message with the payload bytes ce ba e1 bd b9 cf 83 ce bc ce b5. This is the Greek word “kosme” and is valid UTF-8, so it should be echoed. Now send a text message with the bytes ce ba ff. The byte ff can never appear in UTF-8, so your server should close the connection with code 1007. Finally, send a valid multi-byte character split across two fragments, for example ce in the first fragment and ba in the second. This should be accepted and echoed.

Step 10
In this step your goal is to implement the closing handshake.

Either side can close a WebSocket connection by sending a close frame (0x8). The payload of a close frame is optional. If present, it begins with a 2 byte status code in network byte order, optionally followed by a UTF-8 reason. When your server receives a close frame, it should reply with a close frame that echoes the status code, and then close the TCP connection. If the close frame had no payload, reply with code 1000 (normal closure) or an empty close frame.

Now go back and use this for the error cases from earlier steps. When your server needs to close because of an error, it should send a close frame with the right status code before closing the connection, for example 1002 for an unmasked frame and 1007 for invalid UTF-8.

Testing: Connect with websocat and press Ctrl+C or send EOF. Your server should log a clean close. Using a test client, send the masked close frame for code 1000 and check you get back a close frame with the payload