/** An HTTP/1.1 request without its body, which is all a WebSocket handshake needs. */
export interface HttpRequest {
  method: string;
  path: string;
  version: string;
  /** Keyed by lower-case name, because header names are case-insensitive. */
  headers: Map<string, string>;
}

export type ParseResult =
  | { status: 'incomplete' }
  | { status: 'malformed' }
  /** `rest` is whatever arrived after the request, such as the client's first frame. */
  | { status: 'complete'; request: HttpRequest; rest: Buffer };

/** Stops a client from filling memory with a request that never ends. */
const MAX_REQUEST_BYTES = 16 * 1024;

const END_OF_HEADERS = '\r\n\r\n';
const REQUEST_LINE = /^([!#$%&'*+.^_`|~\w-]+) ([\x21-\x7e]+) (HTTP\/1\.[01])$/;
// Control characters are refused in values, so a client can't smuggle escape codes into our logs.
const HEADER_LINE = /^([!#$%&'*+.^_`|~\w-]+):([\t\x20-\x7e\x80-\xff]*)$/;

/** Parses everything received so far. Call it again with more bytes while it returns `incomplete`. */
export function parseHttpRequest(data: Buffer): ParseResult {
  const end = data.indexOf(END_OF_HEADERS);
  const size = end === -1 ? data.length : end + END_OF_HEADERS.length;
  if (size > MAX_REQUEST_BYTES) return { status: 'malformed' };
  if (end === -1) return { status: 'incomplete' };

  const [requestLine = '', ...headerLines] = data.toString('latin1', 0, end).split('\r\n');

  const [, method, path, version] = REQUEST_LINE.exec(requestLine) ?? [];
  if (!method || !path || !version) return { status: 'malformed' };

  const headers = new Map<string, string>();
  for (const line of headerLines) {
    const [, rawName, rawValue] = HEADER_LINE.exec(line) ?? [];
    if (rawName === undefined || rawValue === undefined) return { status: 'malformed' };

    const name = rawName.toLowerCase();
    const value = rawValue.trim();
    const previous = headers.get(name);
    headers.set(name, previous === undefined ? value : `${previous}, ${value}`);
  }

  return { status: 'complete', request: { method, path, version, headers }, rest: data.subarray(size) };
}
