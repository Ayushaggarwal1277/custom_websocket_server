import { parseArgs } from 'node:util';

const DEFAULT_PORT = '9001';

/** Reads `--port` from the command line arguments. */
export function parsePort(args: string[]): number {
  const { values } = parseArgs({ args, options: { port: { type: 'string', default: DEFAULT_PORT } } });

  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port > 65_535) {
    throw new Error(`Invalid port "${values.port}": expected a whole number from 0 to 65535`);
  }
  return port;
}
