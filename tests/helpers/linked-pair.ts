import fs from 'node:fs';
import http from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createBackend } from '../../server/backend/backend.ts';
import { closeServer, listenOnLoopback } from './http-server.ts';
import { settleBackendShutdown } from './lanes.ts';
import { createMachine, environmentRestorer, REPO_ROOT, startDesktopProcess, stopDesktopProcess } from './machine-pair.ts';
import type { LinkedPair } from './machine-pair.ts';
import { waitForFsWatchToArm } from './wait-for.ts';

const SHARED_ORIGIN = 'https://github.com/example/shared.git';

async function bootLinkedPair(remoteSockets: Set<Socket>): Promise<LinkedPair> {
  const machineFolder = (label: string) => fs.mkdtempSync(path.join(os.tmpdir(), `glimmervoid-machine-${label}-`));
  const home = await createMachine(machineFolder('home'), 'home', ['laptop-notes'], { 'laptop-notes': SHARED_ORIGIN });
  const desktop = await createMachine(machineFolder('desktop'), 'desktop', ['renderer', 'scratch'], { renderer: SHARED_ORIGIN.replace('shared', 'Shared') });
  const desktopProcess = await startDesktopProcess(desktop);
  const restoreEnvironment = environmentRestorer('GLIMMERVOID_CONFIG', 'GLIMMERVOID_HOME');
  process.env.GLIMMERVOID_CONFIG = home.configPath;
  process.env.GLIMMERVOID_HOME = home.folder;
  const [localServer, remoteServer] = [http.createServer(), http.createServer()];
  const homeBackend = createBackend(localServer, { staticDir: path.join(REPO_ROOT, 'public') });
  localServer.on('request', homeBackend.app);
  await listenOnLoopback(localServer, home.localPort);
  homeBackend.remote.attach(remoteServer);
  remoteServer.on('connection', (socket) => {
    remoteSockets.add(socket);
    socket.once('close', () => { remoteSockets.delete(socket); });
  });
  await listenOnLoopback(remoteServer, home.remotePort);
  homeBackend.remote.markBound(home.remotePort);
  await waitForFsWatchToArm();
  return { home, homeBackend, homeServers: [localServer, remoteServer], desktop, desktopProcess, restoreEnvironment };
}

async function stopLinkedPair({ home, homeBackend, homeServers, desktop, desktopProcess, restoreEnvironment }: LinkedPair): Promise<void> {
  await stopDesktopProcess(desktopProcess);
  await settleBackendShutdown(homeBackend);
  for (const server of homeServers) {
    server.closeAllConnections();
    await closeServer(server);
  }
  restoreEnvironment();
  for (const { folder } of [home, desktop]) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}

export { bootLinkedPair, stopLinkedPair };
