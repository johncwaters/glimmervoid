import '../support/disable-telemetry.ts';
import '../support/git-local-env.ts';
import http from 'node:http';

import { createBackend, startBackendLinks } from '../../server/backend/backend.ts';

const [clientDirectory, portText] = process.argv.slice(2);
if (!clientDirectory || !portText) throw new Error('machine-server needs the built dashboard folder and a port');

const httpServer = http.createServer();
const backend = createBackend(httpServer, { staticDir: clientDirectory });
httpServer.on('request', backend.app);

async function stop(): Promise<void> {
  const outcome = backend.shutdown();
  await Promise.allSettled([...outcome.reaps, ...outcome.stoppers.map(({ promise }) => promise)]);
  process.exit(0);
}

process.once('SIGTERM', () => {
  stop().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
});

httpServer.listen(Number(portText), '127.0.0.1', () => {
  startBackendLinks(backend).then(
    () => { console.log('machine server ready'); },
    (error: unknown) => {
      console.error(error);
      process.exit(1);
    },
  );
});
