import { randomInt } from 'node:crypto';
import net from 'node:net';
import type { Server } from 'node:net';

const LOWEST_RESERVED_PORT = 20_000;
const LOWEST_PORT_SYSTEMS_HAND_OUT = 32_768;
const MAX_PORT_TRIES = 50;

function boundPort(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the server is not listening on a TCP port');
  }
  return address.port;
}

function listenOnLoopback(server: Server, port = 0): Promise<number> {
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(boundPort(server)));
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function canListenOn(port: number): Promise<boolean> {
  const probe = net.createServer();
  return new Promise((resolve) => {
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => { probe.close(() => resolve(true)); });
  });
}

async function reserveFreePort(): Promise<number> {
  for (let tryCount = 0; tryCount < MAX_PORT_TRIES; tryCount += 1) {
    const port = randomInt(LOWEST_RESERVED_PORT, LOWEST_PORT_SYSTEMS_HAND_OUT);
    if (await canListenOn(port)) return port;
  }
  throw new Error(`no free port in ${MAX_PORT_TRIES} tries`);
}

export { boundPort, closeServer, listenOnLoopback, reserveFreePort };
