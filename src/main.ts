import { parsePort } from './port.ts';
import { createWebSocketServer } from './server.ts';

try {
  const port = parsePort(process.argv.slice(2));
  const server = createWebSocketServer({ log: console.log });

  server.on('error', (error) => {
    console.error(`Server error: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, () => console.log(`Listening on port ${port}`));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
