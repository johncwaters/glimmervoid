import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

import {
  LINKED_HOME_HEADER,
  MACHINE_LINK_PROTOCOL_VERSION,
  MACHINE_UPDATE_ROUTE,
  MachineEntry,
} from '../shared/contracts/machines.ts';
import type { MachineFeedFrame, MachineView } from '../shared/contracts/machines.ts';
import { STATES } from '../shared/states.ts';
import type { SessionState } from '../shared/states.ts';
import { createBackendUpdateCheck } from '../server/backend/backend-update.ts';
import type { UpdateStatus } from '../server/backend/backend-update.ts';
import { shippedProgramFileNames } from '../server/core/runtime-paths.ts';
import { startBackendIdleRestart } from '../server/idle-restart-wiring.ts';
import { createAnswerHome } from '../server/machines/linked-home-requests.ts';
import { decideMachineProxy, machineFramePath } from '../server/machines/core/machine-proxy-core.ts';
import { cookieHeaderOf } from '../server/machines/machine-client.ts';
import { createMachineUpdateSync } from '../server/machines/machine-update-sync.ts';
import { mountMachineUpdateRoutes, sha256OfFile } from '../server/machines/update-routes.ts';
import type { MachineUpdatePort } from '../server/machines/update-routes.ts';
import { createUpdateApplyLane } from '../server/update-apply.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { waitFor } from './helpers/wait-for.ts';

const PEER_COOKIE = 'device-1.secret-token-value';
const HOME_ID = '11111111-1111-4111-8111-111111111111';

async function refuseGit(): Promise<never> {
  throw new Error('binary update test must not invoke git');
}

function makeUpdateStatus(latest: string, isAvailable: boolean): UpdateStatus {
  return {
    updateAvailable: isAvailable,
    current: '1.0.0',
    latest,
    currentSha: null,
    latestSha: null,
    releaseUrl: null,
    command: 'glimmervoid-update',
    flavor: 'binary',
    channel: 'release',
    reason: null,
    deprecation: null,
    installedBranch: null,
    upstream: null,
    isTreeClean: null,
    lastCheckAt: 0,
    platform: process.platform,
    journalSummary: null,
    applyRefusal: null,
  };
}

function makeFakeSession(overrides: { state?: SessionState; isSandboxed?: boolean; ephemeral?: boolean } = {}) {
  return {
    state: overrides.state ?? STATES.RUNNING,
    hasBackgroundWork: false,
    hasLivePty: true,
    isSandboxed: overrides.isSandboxed ?? false,
    ephemeral: overrides.ephemeral ?? false,
    _startPending: null,
    _teardownPending: () => false,
    _terminal: () => ({ canOutliveServer: () => true }),
  };
}

function writeBinarySet(binDir: string, options: { version: string; relayText: string; fnoxText: string; executableBody?: string }) {
  fs.mkdirSync(binDir, { recursive: true });
  const [mainName, relayName, fnoxName] = shippedProgramFileNames(process.platform);
  const executablePath = path.join(binDir, mainName);
  const scriptBody = options.executableBody ?? `#!/bin/sh\necho ${options.version}\n`;
  fs.writeFileSync(executablePath, scriptBody, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, relayName), options.relayText, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, fnoxName), options.fnoxText, { mode: 0o755 });
  return { executablePath, mainName, relayName, fnoxName };
}

function createFakeRegistry(entry: MachineEntry) {
  const events = new EventEmitter<{ change: [view: MachineView, frame: MachineFeedFrame | null]; removed: [machineId: string] }>();
  let views: MachineView[] = [];
  return {
    events,
    homeId: () => HOME_ID,
    list: () => views,
    emitView(view: MachineView) {
      views = [view];
      events.emit('change', view, null);
    },
    entry,
  };
}

function viewOf(entry: MachineEntry, overrides: { protocol: number; minProtocol?: number; build: string; state?: MachineView['state']; reason?: MachineView['reason'] }): MachineView {
  return {
    entry,
    state: overrides.state ?? 'connected',
    reason: overrides.reason ?? null,
    info: {
      protocol: overrides.protocol,
      ...(overrides.minProtocol === undefined ? {} : { minProtocol: overrides.minProtocol }),
      name: entry.name,
      build: overrides.build,
      liveSessionCount: 1,
      memoryAvailableMb: 4096,
      nextSessionWakeAt: null,
    },
    sessions: [],
    isPartial: false,
    problem: null,
    failedSleep: null,
  };
}

function createTestUpdateHarness(root: string, options: {
  initialVersion: string; releaseLatest: string; isReleaseAvailable: boolean;
  isBackgroundDownloadOn?: boolean; executableDir?: string; updaterBody?: string;
}) {
  fs.mkdirSync(root, { recursive: true });
  const binDir = options.executableDir ?? path.join(root, 'bin');
  const versionFile = path.join(root, 'version.txt');
  fs.writeFileSync(versionFile, options.initialVersion);
  const files = writeBinarySet(binDir, {
    version: options.initialVersion,
    relayText: `relay-${options.initialVersion}`,
    fnoxText: 'shared-fnox-bytes',
    executableBody: `#!/bin/sh\ncat ${JSON.stringify(versionFile)}\n`,
  });
  let isReleaseAvailable = options.isReleaseAvailable;
  let releaseLatest = options.releaseLatest;
  let checkCount = 0;
  let applyCount = 0;
  let restartCount = 0;
  let isBlockerActive = false;
  fs.writeFileSync(
    path.join(binDir, 'glimmervoid-update'),
    options.updaterBody ?? `#!/bin/sh\nprintf '%s' ${JSON.stringify(releaseLatest)} > ${JSON.stringify(versionFile)}\n`,
    { mode: 0o755 },
  );
  const lane = createUpdateApplyLane({
    gitWorkspace: { fetchOrigin: refuseGit, mergeFastForwardTo: refuseGit, probeWorktreeDirty: refuseGit, removeWorktreeByPath: refuseGit, resetKeepTo: refuseGit, stageDetachedWorktree: refuseGit },
    packageRoot: path.join(root, 'snapshot'),
    journalPath: path.join(root, 'update-journal.json'),
    getUpdateStatus: () => makeUpdateStatus(releaseLatest, isReleaseAvailable),
    getUpdateChannel: () => 'release',
    broadcastControl: () => {},
    logger: { log: () => {}, warn: () => {} },
    platform: process.platform,
    standaloneExecutablePath: files.executablePath,
  });
  lane.startAfterListening({ listening: true, once: () => {}, removeListener: () => {} });
  const updateCheck = createBackendUpdateCheck({
    config: { checkForUpdates: true, updateChannel: 'release' },
    currentVersion: options.initialVersion,
    platform: process.platform,
    checkForUpdate: async () => {
      checkCount += 1;
      return makeUpdateStatus(releaseLatest, isReleaseAvailable);
    },
    getUpdateJournal: lane.getJournal,
    isRestartRequested: lane.isRestartRequested,
    getBinaryUpdaterPath: () => path.join(binDir, 'glimmervoid-update'),
    probeBinaryUpdater: lane.probeBinaryUpdater,
    broadcastControl: () => {},
    logger: { log: () => {} },
    ...(options.isBackgroundDownloadOn ? { downloadUpdate: () => { applyCount += 1; return lane.applyUpdate(); } } : {}),
  });
  const keptSession = makeFakeSession();
  const blockerSession = makeFakeSession({ isSandboxed: true });
  const idleRestart = startBackendIdleRestart({
    allLiveSessions: () => (isBlockerActive ? [keptSession, blockerSession] : [keptSession]),
    keptSessions: () => [keptSession],
    openDashboardCount: () => 1,
    hasTerminalKeeper: () => true,
    isIdleRestartAllowed: () => false,
    getUpdateJournal: lane.getJournal,
    noteRestartRequested: () => lane.noteRestartRequested(),
    broadcastControlFlushed: async () => {},
    requestRestart: async () => { restartCount += 1; },
    log: { log: () => {}, warn: () => {} },
  });
  const port: MachineUpdatePort = {
    checkNow: updateCheck.checkNow,
    applyUpdate: async () => {
      applyCount += 1;
      return lane.applyUpdate();
    },
    installStagedBinaries: lane.installStagedBinaries,
    standaloneExecutablePath: lane.standaloneExecutablePath,
    isStandaloneBinaryInstall: lane.isStandaloneBinaryInstall,
    isAutoSelfUpdateAllowed: lane.isStandaloneBinaryInstall,
    whenIdle: lane.whenIdle,
    getUpdateStatus: updateCheck.getStatus,
    getUpdateJournal: lane.getJournal,
    requestKeeperSafeRestart: idleRestart.requestImmediateRestart,
  };
  return {
    binDir, files, lane, idleRestart, port,
    setReleaseAvailable(isNextAvailable: boolean, nextLatest = releaseLatest) {
      isReleaseAvailable = isNextAvailable;
      releaseLatest = nextLatest;
    },
    setBlockerActive(isNextBlocked: boolean) { isBlockerActive = isNextBlocked; },
    counts: () => ({ checkCount, applyCount, restartCount }),
    stop: async () => {
      updateCheck.stop();
      idleRestart.stop();
      await lane.stop();
    },
  };
}

async function startPeerUpdateServer(options: {
  update: () => MachineUpdatePort;
  isRemoteRequest?: () => boolean;
  onPut?: (fileName: string) => void;
}) {
  const app = express();
  app.use((request, _response, next) => {
    if (request.method === 'PUT' && request.path.startsWith(`${MACHINE_UPDATE_ROUTE}/binary/`)) {
      const fileName = request.path.split('/').at(-1) ?? '';
      options.onPut?.(fileName);
    }
    next();
  });
  const isRemoteRequest = options.isRemoteRequest ?? (() => true);
  const deviceIdOf = (request: http.IncomingMessage) => (request.headers.cookie === cookieHeaderOf(PEER_COOKIE) ? 'device-1' : null);
  const answerHome = createAnswerHome({ isRemoteRequest, deviceIdOf });
  const routes = mountMachineUpdateRoutes(app, {
    answerHome,
    isRemoteRequest,
    deviceIdOf,
    update: options.update,
    diskHeadroomMarginBytes: 0,
    log: { log: () => {}, warn: () => {} },
  });
  const server = http.createServer(app);
  const port = await listenOnLoopback(server);
  return {
    url: `http://127.0.0.1:${port}`,
    stop: async () => {
      routes.stop();
      server.closeAllConnections();
      await closeServer(server);
    },
  };
}

test('main self-updates immediately when a linked machine is newer, avoids looping when no release exists, and waits for unkept sessions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-self-update-sync-'));
  const harness = createTestUpdateHarness(root, { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: false, isBackgroundDownloadOn: true });
  const entry = MachineEntry.parse({ id: 'pop-os', name: 'pop-os', url: 'http://127.0.0.1:1' });
  const registry = createFakeRegistry(entry);
  let nowMs = 1_000;
  const notices: string[] = [];
  const sync = createMachineUpdateSync({
    registry,
    readDeviceCookie: async () => PEER_COOKIE,
    ownBuild: '1.0.0+aaaa1111',
    ownVersion: '1.0.0',
    now: () => nowMs,
    update: () => harness.port,
    onNoticeChanged: (machineId) => { notices.push(sync.noticeOf(machineId)?.state ?? 'cleared'); },
    log: { log: () => {}, warn: () => {} },
  });
  try {
    const aheadPeer = viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '1.0.0+bbbb2222' });
    registry.emitView(aheadPeer);
    await waitFor(() => harness.counts().checkCount === 1 && sync.noticeOf('pop-os')?.state === 'idle', 'no-release check settles to idle');
    assert.equal(harness.counts().applyCount, 0);

    registry.emitView(viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '9.9.9+rotated1' }));
    registry.emitView(viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: 18, build: '1.0.0+matched' }));
    registry.emitView(viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '9.9.9+rotated2' }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.counts().checkCount, 1, 'rotating build or protocol toggles must not bypass the 15-minute cooldown');

    nowMs += 15 * 60_000 + 1;
    harness.setBlockerActive(true);
    harness.setReleaseAvailable(true, '2.0.0');
    registry.emitView(viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '2.0.0+cccc3333' }));
    await waitFor(() => sync.noticeOf('pop-os')?.state === 'waiting-for-idle', 'production background-download path stages and waits for unkept session');
    assert.equal(harness.counts().restartCount, 0);
    assert.ok(notices.includes('syncing') && notices.includes('waiting-for-idle'));

    harness.setBlockerActive(false);
    assert.equal(harness.idleRestart.requestImmediateRestart(), 'restarting');
    await waitFor(() => harness.counts().restartCount === 1, 'keeper-safe restart runs once blocker clears');
  } finally {
    sync.stop();
    await harness.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('main triggers peer release update over the paired link and falls back to SHA-256 delta binary push skipping unchanged fnox', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-peer-sync-'));
  const peerReleaseRoot = path.join(root, 'peer-release');
  const peerBinaryRoot = path.join(root, 'peer-binary');
  const mainBinDir = path.join(root, 'main-bin');
  const mainFiles = writeBinarySet(mainBinDir, { version: '2.0.0', relayText: 'relay-2.0.0-new', fnoxText: 'shared-fnox-bytes' });

  const peerRelease = createTestUpdateHarness(peerReleaseRoot, { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: true, isBackgroundDownloadOn: true });
  const peerBinary = createTestUpdateHarness(peerBinaryRoot, { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: true, updaterBody: '#!/bin/sh\nexit 0\n' });
  const uploadedFileNames: string[] = [];
  const releaseServer = await startPeerUpdateServer({ update: () => peerRelease.port });
  const binaryServer = await startPeerUpdateServer({ update: () => peerBinary.port, onPut: (name) => uploadedFileNames.push(name) });
  const unsupportedServer = http.createServer(express());
  const unsupportedPort = await listenOnLoopback(unsupportedServer);

  const releaseEntry = MachineEntry.parse({ id: 'peer-rel', name: 'peer-rel', url: releaseServer.url });
  const binaryEntry = MachineEntry.parse({ id: 'peer-bin', name: 'peer-bin', url: binaryServer.url });
  const unsupportedEntry = MachineEntry.parse({ id: 'peer-404', name: 'peer-404', url: `http://127.0.0.1:${unsupportedPort}` });
  const registry = createFakeRegistry(releaseEntry);
  const sync = createMachineUpdateSync({
    registry,
    readDeviceCookie: async () => PEER_COOKIE,
    ownBuild: '2.0.0+aaaa1111',
    ownVersion: '2.0.0',
    update: () => ({
      ...peerRelease.port,
      standaloneExecutablePath: () => mainFiles.executablePath,
      isStandaloneBinaryInstall: () => true,
    }),
    onNoticeChanged: () => {},
    log: { log: () => {}, warn: () => {} },
  });
  try {
    registry.emitView(viewOf(releaseEntry, { protocol: 20, minProtocol: 18, build: '1.0.0+11110000', state: 'incompatible', reason: { code: 'update-that-machine' } }));
    await waitFor(() => sync.noticeOf('peer-rel')?.state === 'restarting', 'peer release update joins background download and restarts');
    await waitFor(() => peerRelease.counts().restartCount === 1, 'peer release server restarted');

    peerBinary.setBlockerActive(true);
    registry.emitView(viewOf(binaryEntry, { protocol: 20, minProtocol: 18, build: '1.0.0+22220000', state: 'incompatible', reason: { code: 'update-that-machine' } }));
    await waitFor(() => sync.noticeOf('peer-bin')?.state === 'waiting-for-idle', 'release-binaries-pending falls back to binary push and waits for unkept session');
    assert.deepEqual(uploadedFileNames.toSorted(), [mainFiles.mainName, mainFiles.relayName].toSorted(), 'unchanged glimmervoid-fnox must be skipped by SHA-256 delta');
    assert.equal(peerBinary.counts().restartCount, 0);
    assert.equal(fs.readFileSync(path.join(peerBinary.binDir, mainFiles.relayName), 'utf8'), 'relay-2.0.0-new');
    assert.equal(fs.readdirSync(peerBinary.binDir).filter((name) => name.startsWith('.glimmervoid-incoming-')).length, 0);

    peerBinary.setBlockerActive(false);
    assert.equal(peerBinary.idleRestart.requestImmediateRestart(), 'restarting');
    await waitFor(() => peerBinary.counts().restartCount === 1, 'peer binary server restarts once blocker clears');

    registry.emitView(viewOf(binaryEntry, { protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: 18, build: '2.0.0+aaaa1111' }));
    assert.equal(sync.noticeOf('peer-bin'), null, 'matching protocol clears update notice');

    registry.emitView(viewOf(unsupportedEntry, { protocol: 20, minProtocol: 18, build: '1.0.0+33330000', state: 'incompatible', reason: { code: 'update-that-machine' } }));
    await waitFor(() => sync.noticeOf('peer-404')?.state === 'idle', 'HTTP 404 from peer settles cleanly to idle instead of failed');
  } finally {
    sync.stop();
    unsupportedServer.closeAllConnections();
    await closeServer(unsupportedServer);
    await releaseServer.stop();
    await binaryServer.stop();
    await peerRelease.stop();
    await peerBinary.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('update routes enforce pairing, remote listener, allowlist, platform/arch, SHA-256, version rollback, and browser frame proxy refusal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-update-security-'));
  const harness = createTestUpdateHarness(root, { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: false });
  let isRemote = true;
  const server = await startPeerUpdateServer({ update: () => harness.port, isRemoteRequest: () => isRemote });
  const headers = { cookie: cookieHeaderOf(PEER_COOKIE), 'content-type': 'application/json', [LINKED_HOME_HEADER]: HOME_ID };
  const [mainName, relayName] = shippedProgramFileNames(process.platform);
  const originalMain = fs.readFileSync(path.join(harness.binDir, mainName), 'utf8');
  const originalRelay = fs.readFileSync(path.join(harness.binDir, relayName), 'utf8');
  try {
    const secret = crypto.randomBytes(32);
    const framePrefix = machineFramePath(secret, 'pop-os', { kind: 'local' }).slice(0, -1);
    for (const blockedPath of ['/machine-link/update/release', '/machine-link/update/binary/plan', '/%6dachine-link/update/release']) {
      const decision = decideMachineProxy(
        { url: `${framePrefix}${blockedPath}`, listener: 'local', isOwner: true, isUpgrade: false, fetchMode: 'cors', fetchDest: 'empty' },
        { secretOf: () => secret, isDeviceTrusted: () => true },
      );
      assert.deepEqual(decision, { action: 'refuse' }, `browser frame proxy must refuse ${blockedPath}`);
    }

    const unauthenticated = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(unauthenticated.status, 404);

    isRemote = false;
    const onLocalListener = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/release`, { method: 'POST', headers, body: '{}' });
    assert.equal(onLocalListener.status, 404);
    isRemote = true;

    const wrongArch = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/plan`, {
      method: 'POST', headers,
      body: JSON.stringify({ platform: process.platform, arch: 'nonexistent-arch', targetVersion: '2.0.0', files: [{ fileName: mainName, sizeBytes: 10, sha256: 'a'.repeat(64) }] }),
    });
    assert.equal((await wrongArch.json() as { outcome: string }).outcome, 'ineligible');

    const nonSemverTarget = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/plan`, {
      method: 'POST', headers,
      body: JSON.stringify({ platform: process.platform, arch: process.arch, targetVersion: '2.0.0+canary', files: [{ fileName: mainName, sizeBytes: 10, sha256: 'a'.repeat(64) }] }),
    });
    assert.equal(nonSemverTarget.status, 400, 'non-semver targetVersion must fail closed');

    const forwardCompatRelease = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/release`, {
      method: 'POST', headers,
      body: JSON.stringify({ requestedVersion: '3.0.0', futureOptionalField: true }),
    }).then((response) => response.json() as Promise<{ ok: boolean; outcome: string }>);
    assert.equal(forwardCompatRelease.outcome, 'no-release', 'additive request fields and mismatched requestedVersion must be tolerated cleanly');

    const cellarHarness = createTestUpdateHarness(path.join(root, 'homebrew'), {
      initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: false,
      executableDir: path.join(root, 'homebrew', 'Cellar', 'glimmervoid', '1.0.0', 'bin'),
    });
    const cellarServer = await startPeerUpdateServer({ update: () => cellarHarness.port });
    try {
      const cellarPlan = await fetch(`${cellarServer.url}${MACHINE_UPDATE_ROUTE}/binary/plan`, {
        method: 'POST', headers,
        body: JSON.stringify({ platform: process.platform, arch: process.arch, targetVersion: '2.0.0', files: [{ fileName: mainName, sizeBytes: 10, sha256: 'a'.repeat(64) }] }),
      }).then((response) => response.json() as Promise<{ ok: boolean; outcome: string }>);
      assert.equal(cellarPlan.outcome, 'ineligible', 'Homebrew Cellar install must refuse binary push');
    } finally {
      await cellarServer.stop();
      await cellarHarness.stop();
    }

    const evilName = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/plan`, {
      method: 'POST', headers,
      body: JSON.stringify({ platform: process.platform, arch: process.arch, targetVersion: '2.0.0', files: [{ fileName: '../evil', sizeBytes: 10, sha256: 'a'.repeat(64) }] }),
    });
    assert.equal(evilName.status, 400);

    const brokenBinDir = path.join(root, 'broken-bin');
    writeBinarySet(brokenBinDir, { version: '2.0.0', relayText: 'relay-broken', fnoxText: 'shared-fnox-bytes', executableBody: '#!/bin/sh\nexit 1\n' });
    const brokenMainPath = path.join(brokenBinDir, mainName);
    const brokenRelayPath = path.join(brokenBinDir, relayName);
    const planReply = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/plan`, {
      method: 'POST', headers,
      body: JSON.stringify({
        platform: process.platform, arch: process.arch, targetVersion: '2.0.0',
        files: [
          { fileName: mainName, sizeBytes: fs.statSync(brokenMainPath).size, sha256: await sha256OfFile(brokenMainPath) },
          { fileName: relayName, sizeBytes: fs.statSync(brokenRelayPath).size, sha256: await sha256OfFile(brokenRelayPath) },
        ],
      }),
    }).then((response) => response.json() as Promise<{ ok: true; sessionId: string; neededFiles: string[] }>);
    assert.equal(planReply.ok, true);

    const corruptPut = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/${planReply.sessionId}/${mainName}`, {
      method: 'PUT',
      headers: { cookie: cookieHeaderOf(PEER_COOKIE), [LINKED_HOME_HEADER]: HOME_ID, 'content-type': 'application/octet-stream' },
      body: 'tampered-bytes',
    });
    assert.equal(corruptPut.status, 400);

    for (const [fileName, filePath] of [[mainName, brokenMainPath], [relayName, brokenRelayPath]] as const) {
      const uploadReply = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/${planReply.sessionId}/${fileName}`, {
        method: 'PUT',
        headers: { cookie: cookieHeaderOf(PEER_COOKIE), [LINKED_HOME_HEADER]: HOME_ID, 'content-type': 'application/octet-stream' },
        body: fs.readFileSync(filePath),
      });
      assert.equal(uploadReply.status, 200);
    }

    const commitReply = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/${planReply.sessionId}/commit`, {
      method: 'POST', headers, body: JSON.stringify({ targetVersion: '2.0.0' }),
    }).then((response) => response.json() as Promise<{ ok: boolean; outcome: string }>);
    assert.equal(commitReply.ok, false);
    assert.equal(commitReply.outcome, 'failed');
    assert.equal(harness.counts().restartCount, 0);
    assert.equal(fs.readFileSync(path.join(harness.binDir, mainName), 'utf8'), originalMain, 'failed --version smoke check must roll back main binary');
    assert.equal(fs.readFileSync(path.join(harness.binDir, relayName), 'utf8'), originalRelay, 'failed --version smoke check must roll back relay binary');
    assert.equal(fs.readdirSync(harness.binDir).filter((name) => name.startsWith('.glimmervoid-incoming-')).length, 0);
  } finally {
    await server.stop();
    await harness.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
