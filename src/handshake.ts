import { createHash } from 'node:crypto';
import type { HttpRequest } from './http-request.ts';

const SUPPORTED_VERSION = '13';

/** Base64 for exactly 16 bytes: 22 characters and two of padding. */
const KEY_FORMAT = /^[A-Za-z0-9+/]{22}==$/;

/** Fixed by RFC 6455 section 1.3, so that only a server that knows WebSocket can answer correctly. */
const HANDSHAKE_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const REASON_PHRASES = {
  400: 'Bad Request',
  426: 'Upgrade Required',
} as const;

export type RejectionCode = keyof typeof REASON_PHRASES;

export type UpgradeCheck =
  | { status: 'accepted'; key: string }
  | { status: 'rejected'; code: RejectionCode; reason: string };

/** Decides whether a request is a valid WebSocket upgrade (RFC 6455 section 4.2.1). */
export function checkUpgrade({ method, version, headers }: HttpRequest): UpgradeCheck {
  if (method !== 'GET') return reject(400, 'The method must be GET');
  if (version !== 'HTTP/1.1') return reject(400, 'The request must use HTTP/1.1');
  if (!hasToken(headers.get('upgrade'), 'websocket')) return reject(400, 'Expected "Upgrade: websocket"');
  if (!hasToken(headers.get('connection'), 'upgrade')) return reject(400, 'Expected "Connection: Upgrade"');

  const protocolVersion = headers.get('sec-websocket-version');
  if (protocolVersion === undefined) return reject(400, 'Sec-WebSocket-Version is missing');
  if (protocolVersion !== SUPPORTED_VERSION) {
    return reject(426, `Only WebSocket version ${SUPPORTED_VERSION} is supported`);
  }

  const key = headers.get('sec-websocket-key');
  if (key === undefined || !KEY_FORMAT.test(key)) {
    return reject(400, 'Sec-WebSocket-Key must be 16 bytes encoded as base64');
  }

  return { status: 'accepted', key };
}

/** Builds the HTTP reply that completes the handshake. Everything after it is WebSocket frames. */
export function acceptanceResponse(key: string): string {
  const accept = createHash('sha1').update(key + HANDSHAKE_GUID).digest('base64');

  return [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n');
}

/** Builds the HTTP reply that turns a client away. */
export function rejectionResponse(code: RejectionCode, reason: string): string {
  const body = `${reason}\n`;
  // A 426 must also name the protocol to upgrade to (RFC 9110 section 15.5.22).
  const headers =
    code === 426
      ? ['Connection: Upgrade, close', 'Upgrade: websocket', `Sec-WebSocket-Version: ${SUPPORTED_VERSION}`]
      : ['Connection: close'];

  return [
    `HTTP/1.1 ${code} ${REASON_PHRASES[code]}`,
    ...headers,
    'Content-Type: text/plain',
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    body,
  ].join('\r\n');
}

function reject(code: RejectionCode, reason: string): UpgradeCheck {
  return { status: 'rejected', code, reason };
}

/** Looks for one option in a comma-separated header such as `keep-alive, Upgrade`, ignoring case. */
function hasToken(header: string | undefined, token: string): boolean {
  return header?.split(',').some((option) => option.trim().toLowerCase() === token) ?? false;
}
