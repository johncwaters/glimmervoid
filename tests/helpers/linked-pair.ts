import fs from 'node:fs';
import http from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createBackend } from '../../server/backend/backend.ts';
import { closeServer, listenOnLoopback, reserveFreePort } from './http-server.ts';
import { settleBackendShutdown } from './lanes.ts';
import type { Backend } from './lanes.ts';
import { createMachine, editConfig, endTerminalKeeper, environmentRestorer, remoteUrl, REPO_ROOT, startDesktopProcess, stopDesktopProcess } from './machine-pair.ts';
import type { LinkedPair, Machine } from './machine-pair.ts';
import { waitForFsWatchToArm } from './wait-for.ts';

const SHARED_ORIGIN = 'https://github.com/example/shared.git';

async function bootLinkedPair(remoteSockets: Set<Socket>, { havePublicAddress = false } = {}): Promise<LinkedPair> {
  const machineFolder = (label: string) => fs.mkdtempSync(path.join(os.tmpdir(), `glimmervoid-machine-${label}-`));
  const home = await createMachine(machineFolder('home'), 'home', ['laptop-notes'], { 'laptop-notes': SHARED_ORIGIN });
  const desktop = await createMachine(machineFolder('desktop'), 'desktop', ['renderer', 'scratch'], { renderer: SHARED_ORIGIN.replace('shared', 'Shared') });
  if (havePublicAddress) for (const machine of [home, desktop]) editConfig(machine, (config) => { config.remote.publicHost = new URL(remoteUrl(machine)).host; });
  const desktopProcess = await startDesktopProcess(desktop);
  const restoreEnvironment = environmentRestorer('GLIMMERVOID_CONFIG', 'GLIMMERVOID_HOME');
  process.env.GLIMMERVOID_CONFIG = home.configPath;
  process.env.GLIMMERVOID_HOME = home.folder;
  return { home, ...await bootHomeBackend(home, remoteSockets), remoteSockets, desktop, desktopProcess, restoreEnvironment };
}

async function bootHomeBackend(home: Machine, remoteSockets: Set<Socket>, beforeLinksConnect: (homeBackend: Backend) => void = () => {}): Promise<Pick<LinkedPair, 'homeBackend' | 'homeServers'>> {
  const [localServer, remoteServer] = [http.createServer(), http.createServer()];
  const homeBackend = createBackend(localServer, { staticDir: path.join(REPO_ROOT, 'public') });
  beforeLinksConnect(homeBackend);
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
  return { homeBackend, homeServers: [localServer, remoteServer] };
}

async function stopHomeBackend({ homeBackend, homeServers }: Pick<LinkedPair, 'homeBackend' | 'homeServers'>): Promise<void> {
  await settleBackendShutdown(homeBackend);
  for (const server of homeServers) {
    server.closeAllConnections();
    await closeServer(server);
  }
}

async function restartHomeBackend(pair: LinkedPair, { whileStopped, beforeLinksConnect }: { whileStopped: () => void | Promise<void>; beforeLinksConnect?: (homeBackend: Backend) => void }): Promise<void> {
  await stopHomeBackend(pair);
  await whileStopped();
  Object.assign(pair, await bootHomeBackend(pair.home, pair.remoteSockets, beforeLinksConnect));
}

async function bootSecondHome({ home, remoteSockets }: LinkedPair, configFilename: string) {
  const configPath = path.join(home.folder, configFilename);
  const secondHome: Machine = { ...home, configPath, localPort: await reserveFreePort(), remotePort: await reserveFreePort() };
  const { machines: _machines, ...config } = JSON.parse(fs.readFileSync(home.configPath, 'utf8'));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, port: secondHome.localPort, remote: { ...config.remote, port: secondHome.remotePort } }));
  const restoreEnvironment = environmentRestorer('GLIMMERVOID_CONFIG');
  process.env.GLIMMERVOID_CONFIG = configPath;
  try {
    const booted = await bootHomeBackend(secondHome, remoteSockets);
    return { ...booted, home: secondHome, stop: () => stopHomeBackend(booted) };
  } finally {
    restoreEnvironment();
  }
}

async function stopLinkedPair(pair: LinkedPair): Promise<void> {
  const { home, desktop, desktopProcess, restoreEnvironment } = pair;
  await stopDesktopProcess(desktopProcess);
  await endTerminalKeeper(desktop);
  await stopHomeBackend(pair);
  restoreEnvironment();
  for (const { folder } of [home, desktop]) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}

export { bootLinkedPair, bootSecondHome, restartHomeBackend, stopLinkedPair };
