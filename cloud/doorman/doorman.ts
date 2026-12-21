import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { credentialStoreKey, directionKey } from '../link/core/link-signing-core.ts';
import { createNudgeSender, createProbeRunner } from '../watcher/probe-runner.ts';
import { createWatcherHome, watcherFilesInFolder } from '../watcher/watcher-home.ts';
import { createWatcherListener } from '../watcher/watcher-listener.ts';
import { DOORMAN_LOCK_FILE_NAME, DOORMAN_PORT_FILE_NAME, DoormanTenantTable } from '../../shared/contracts/doorman.ts';
import { WATCHER_PATH_PREFIX } from '../../shared/contracts/watcher-link.ts';
import type { GithubTokenAnswer } from '../../shared/contracts/watcher-link.ts';
import { nextBackoffMs } from '../../shared/backoff.ts';
import { clock } from '../../shared/clock.ts';
import { errorMessage, isMissingFileError } from '../../shared/text.ts';
import { loadFileLocks } from '../../server/session-temp/session-temp-locks.ts';
import { stampProcessOutputLines } from '../../server/log-stamp.ts';
import { createGithubUserLink } from './github-user.ts';
import { createFileTenantRecordStore } from './tenant-record-store.ts';
import { createFileDoormanState, readLinkSecretHex } from './doorman-state.ts';

type RunningWatcher = { secretHex: string; handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void>; stop(): void };
type DoormanLog = Pick<Console, 'log' | 'warn'>;

const HEARTBEAT_EVERY_MS = 60 * 60 * 1000;
const LOOPBACK_HOST = '127.0.0.1';
const WATCHER_START_RETRY_BASE_MS = 5_000;
const WATCHER_START_RETRY_MAX_MS = 5 * 60_000;

function answerStatus(response: http.ServerResponse, status: number): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ error: http.STATUS_CODES[status] ?? 'error' }));
}

function createDoorman({ table: initialTable, probeFetch = fetch, githubFetch = fetch, now = clock.nowMs, log = console, heartbeatEveryMs = HEARTBEAT_EVERY_MS }: {
  table: DoormanTenantTable;
  probeFetch?: typeof fetch;
  githubFetch?: typeof fetch;
  now?: () => number;
  log?: DoormanLog;
  heartbeatEveryMs?: number;
}) {
  let table = DoormanTenantTable.parse(initialTable);
  let watcher: RunningWatcher | null = null;
  let watcherStart: Promise<RunningWatcher | null> | null = null;
  let watcherRetryTimer: NodeJS.Timeout | null = null;
  let failedWatcherStarts = 0;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let tableUpdates: Promise<void> = Promise.resolve();
  let isClosed = false;
  const records = createFileTenantRecordStore({ watcherHomeFor: () => table.tenant.watcherHome });

  async function createWatcher(secretHex: string): Promise<RunningWatcher> {
    const { slug, serverUrl, watcherHome } = table.tenant;
    const linkSecret = Buffer.from(secretHex, 'hex');
    const sealKey = credentialStoreKey(linkSecret);
    const home = createWatcherHome({ files: watcherFilesInFolder(watcherHome), credentialKey: sealKey, log });
    const nudges = createNudgeSender({ serverUrl, signingKey: directionKey(linkSecret, 'watcher-to-server'), now, log });
    const runner = createProbeRunner({ home, nudges, fetchFn: probeFetch, now, log });
    const githubUser = createGithubUserLink({ slug, app: table.githubApp, store: records, sealKey, fetchFn: githubFetch, now, log, onChange: () => nudges.send('github-connection', null, null) });
    const githubToken = (): Promise<GithubTokenAnswer | null> => githubUser.userAccessGrant().then((user) => ({ user }), (refreshError: unknown) => {
      log.warn(`[doorman] could not refresh the GitHub user token: ${errorMessage(refreshError)}`);
      return null;
    });
    const listener = createWatcherListener({ runner, signingKey: directionKey(linkSecret, 'server-to-watcher'), githubToken, githubConnection: githubUser, now, log });
    const stop = () => {
      githubUser.stop();
      runner.stop();
      nudges.stop();
    };
    await runner.start().catch((startError: unknown) => {
      stop();
      throw startError;
    });
    return { secretHex, handle: listener.handle, stop };
  }

  function stopWatcher(): void {
    if (watcherRetryTimer !== null) clearTimeout(watcherRetryTimer);
    watcherRetryTimer = null;
    watcher?.stop();
    watcher = null;
  }

  function retryWatcherLater(): void {
    if (isClosed || watcherRetryTimer !== null) return;
    failedWatcherStarts += 1;
    const delayMs = nextBackoffMs({ attempt: failedWatcherStarts, baseMs: WATCHER_START_RETRY_BASE_MS, maxMs: WATCHER_START_RETRY_MAX_MS, jitter: 'half' });
    watcherRetryTimer = setTimeout(() => {
      watcherRetryTimer = null;
      void ensureWatcher();
    }, delayMs);
  }

  async function startWatcher(): Promise<RunningWatcher | null> {
    const secretHex = await readLinkSecretHex(table.tenant.linkSecretPath);
    if (secretHex === null) {
      log.warn('[doorman] there is no link secret yet');
      return null;
    }
    const startedWatcher = await createWatcher(secretHex).catch((startError: unknown) => {
      log.warn(`[doorman] the watcher did not start: ${errorMessage(startError)}`);
      return null;
    });
    if (startedWatcher === null) {
      retryWatcherLater();
      return null;
    }
    if (isClosed) {
      startedWatcher.stop();
      return null;
    }
    watcher = startedWatcher;
    failedWatcherStarts = 0;
    return startedWatcher;
  }

  function ensureWatcher(): Promise<RunningWatcher | null> {
    if (watcher !== null) return Promise.resolve(watcher);
    watcherStart ??= startWatcher().finally(() => {
      watcherStart = null;
    });
    return watcherStart;
  }

  async function applyTableNow(nextTable: DoormanTenantTable): Promise<void> {
    await watcherStart;
    const isTableChanged = JSON.stringify(nextTable) !== JSON.stringify(table);
    table = nextTable;
    if (!isTableChanged && watcher !== null && await readLinkSecretHex(table.tenant.linkSecretPath) === watcher.secretHex) return;
    stopWatcher();
    await ensureWatcher();
  }

  function applyTable(nextTable: DoormanTenantTable): Promise<void> {
    const update = tableUpdates.then(() => applyTableNow(DoormanTenantTable.parse(nextTable)));
    tableUpdates = update.catch(() => {});
    return update;
  }

  async function handleRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const requestUrl = URL.parse(request.url ?? '/', 'http://doorman');
    if (requestUrl === null) return answerStatus(response, 400);
    if (!requestUrl.pathname.startsWith(WATCHER_PATH_PREFIX)) return answerStatus(response, 404);
    const runningWatcher = await ensureWatcher();
    if (runningWatcher === null) return answerStatus(response, 503);
    return runningWatcher.handle(request, response);
  }

  const server = http.createServer((request, response) => {
    handleRequest(request, response).catch((requestError: unknown) => {
      log.warn(`[doorman] a request failed: ${errorMessage(requestError)}`);
      answerStatus(response, 500);
    });
  });

  async function listen(port: number): Promise<number> {
    await applyTable(table);
    heartbeatTimer ??= setInterval(() => log.log('[doorman] alive'), heartbeatEveryMs);
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, LOOPBACK_HOST, () => {
        const address = server.address();
        resolve(typeof address === 'object' && address !== null ? address.port : port);
      });
    });
  }

  function close(): Promise<void> {
    isClosed = true;
    if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    stopWatcher();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { listen, applyTable, close };
}

function portFromOption(rawPort: string | null): number | null {
  if (rawPort === null) return 0;
  const port = Number(rawPort);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : null;
}

function refuse(reason: string): number {
  console.error(`doorman: ${reason}`);
  return 1;
}

function untilStopped(tableGone: Promise<void>): Promise<void> {
  return Promise.race([tableGone, new Promise<void>((resolve) => {
    process.once('SIGTERM', () => resolve());
    process.once('SIGINT', () => resolve());
  })]);
}

function holdStateLock(stateDir: string): number | 'held-elsewhere' | 'unlockable' {
  const locks = loadFileLocks();
  if (locks === null) return 'unlockable';
  const lockDescriptor = fs.openSync(path.join(stateDir, DOORMAN_LOCK_FILE_NAME), 'a+');
  if (locks.tryLock(lockDescriptor)) return lockDescriptor;
  fs.closeSync(lockDescriptor);
  return 'held-elsewhere';
}

async function publishBoundPort(portPath: string, boundPort: number): Promise<void> {
  const stagingPath = `${portPath}.${process.pid}`;
  await fsp.writeFile(stagingPath, `${boundPort}\n`);
  await fsp.rename(stagingPath, portPath);
}

async function withdrawBoundPort(portPath: string, boundPort: number): Promise<void> {
  const publishedText = await fsp.readFile(portPath, 'utf8').catch(() => '');
  if (publishedText.trim() !== String(boundPort)) return;
  await fsp.rm(portPath, { force: true });
}

async function runDoormanCli({ tablePath, rawPort }: { tablePath: string | null; rawPort: string | null }): Promise<number> {
  stampProcessOutputLines();
  if (tablePath === null) return refuse('--tenants must name the tenant table file');
  const port = portFromOption(rawPort);
  if (port === null) return refuse('--port must be a port from 0 to 65535');
  const state = createFileDoormanState({ tablePath });
  const table = await state.readTable().catch((readError: unknown) => new Error(errorMessage(readError)));
  if (table instanceof Error) return refuse(`${state.where} is not a tenant table: ${table.message}`);
  const stateLock = holdStateLock(state.lockFolder);
  if (stateLock === 'held-elsewhere') {
    console.log(`[doorman] another doorman already serves ${state.where}`);
    return 0;
  }
  if (stateLock === 'unlockable') console.warn(`[doorman] file locks are unavailable, so a second doorman for ${state.where} is not refused`);
  const doorman = createDoorman({ table });
  const boundPort = await doorman.listen(port);
  const portPath = path.join(state.lockFolder, DOORMAN_PORT_FILE_NAME);
  await publishBoundPort(portPath, boundPort);
  console.log(`[doorman] listening on ${LOOPBACK_HOST}:${boundPort} from ${state.where}`);
  let markTableGone: () => void = () => {};
  const tableGone = new Promise<void>((resolve) => {
    markTableGone = resolve;
  });
  const reload = (): Promise<boolean> => state.readTable().then(doorman.applyTable).then(() => true, (reloadError: unknown) => {
    if (isMissingFileError(reloadError)) {
      console.log(`[doorman] ${state.where} is gone, stopping`);
      markTableGone();
      return true;
    }
    console.warn(`[doorman] kept the previous tenant table: ${errorMessage(reloadError)}`);
    return false;
  });
  const stopWatching = state.watchTable(reload);
  process.on('SIGHUP', reload);
  await untilStopped(tableGone);
  stopWatching();
  process.off('SIGHUP', reload);
  await doorman.close();
  await withdrawBoundPort(portPath, boundPort);
  return 0;
}

export { createDoorman, runDoormanCli };
