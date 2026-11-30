import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBackendUpdateCheck } from '../server/backend/backend-update.ts';
import { createUpdateApplyLane } from '../server/update-apply.ts';
import { glimmervoidHomeDir } from '../server/config-store.ts';
import { sendInstallReport } from '../server/install-report.ts';
import { checkForUpdate } from '../server/update-check.ts';
import type { UpdateCheckStatus } from '../server/update-check.ts';
import type { UpdateDownloadReport, UpdateInstallReport } from '../shared/contracts/update-journal.ts';
import type { UpdateStatus } from '../shared/contracts/control-messages.ts';

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

function releaseFetch(tagName: string): typeof fetch {
  return (async () => Response.json({ tag_name: tagName, body: '' })) as typeof fetch;
}

function checkedStatus(latest: string): UpdateCheckStatus {
  return {
    updateAvailable: true,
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
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('the first check after updating to 1.0.0 reports 2.0.0 even though the saved answer from before the update named 1.0.0', async () => {
  const packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-update-delivery-'));
  const homeDir = glimmervoidHomeDir();
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'update-check.json'), JSON.stringify({
    lastCheckAt: Date.now(),
    channel: 'release',
    latestVersion: '1.0.0',
    latestSha: null,
    releaseSource: 'github-latest-release',
    reason: null,
    installedVersion: '0.9.0',
    deprecation: null,
  }));
  try {
    const status = await checkForUpdate({ currentVersion: '1.0.0', fetchFn: releaseFetch('v2.0.0'), packageRoot });
    assert.equal(status.latest, '2.0.0');
    assert.equal(status.updateAvailable, true);
  } finally {
    fs.rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('a server with no dashboard tab open checks again every 15 minutes', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  let checkCount = 0;
  const updateCheck = createBackendUpdateCheck({
    config: { checkForUpdates: true, updateChannel: 'release' },
    currentVersion: '1.0.0',
    platform: 'linux',
    checkForUpdate: async () => {
      checkCount += 1;
      return checkedStatus('1.0.0');
    },
    broadcastControl: () => {},
    logger: { log: () => {} },
  });
  updateCheck.start();
  await settle();
  context.mock.timers.tick(FIFTEEN_MINUTES_MS);
  await settle();
  updateCheck.stop();
  assert.equal(checkCount, 2);
});

async function refuseGit(): Promise<never> {
  throw new Error('a binary install must not run git');
}

test('a release published while 2.0.0 waits for a restart replaces it, so one restart lands 3.0.0', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-update-supersede-'));
  const installDirectory = path.join(root, 'bin');
  fs.mkdirSync(installDirectory, { recursive: true });
  const versionFile = path.join(root, 'installed-version.txt');
  const publishedVersionFile = path.join(root, 'published-version.txt');
  fs.writeFileSync(versionFile, '1.0.0');
  fs.writeFileSync(publishedVersionFile, '2.0.0');
  const executablePath = path.join(installDirectory, 'glimmervoid');
  fs.writeFileSync(executablePath, `#!/bin/sh\ncat ${JSON.stringify(versionFile)}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(installDirectory, 'glimmervoid-update'), `#!/bin/sh\ncp ${JSON.stringify(publishedVersionFile)} ${JSON.stringify(versionFile)}\n`, { mode: 0o755 });
  const installRecordPath = path.join(root, 'update-install.json');
  const downloadReports: UpdateDownloadReport[] = [];
  let latestRelease = '2.0.0';
  const statusFor = (): UpdateStatus => ({ ...checkedStatus(latestRelease), platform: 'darwin', managedBy: null, journalSummary: null, applyRefusal: null });
  const lane = createUpdateApplyLane({
    gitWorkspace: { fetchOrigin: refuseGit, mergeFastForwardTo: refuseGit, probeWorktreeDirty: refuseGit, removeWorktreeByPath: refuseGit, resetKeepTo: refuseGit, stageDetachedWorktree: refuseGit },
    packageRoot: path.join(root, 'snapshot'),
    journalPath: path.join(root, 'update-journal.json'),
    getUpdateStatus: statusFor,
    getUpdateChannel: () => 'release',
    installRecordPath,
    reportDownload: (report) => downloadReports.push(report),
    broadcastControl: () => {},
    logger: { log: () => {}, warn: () => {} },
    platform: 'darwin',
    standaloneExecutablePath: executablePath,
  });
  lane.startAfterListening({ listening: true, once: () => {}, removeListener: () => {} });
  try {
    const firstStaged = await lane.applyUpdate();
    assert.equal(firstStaged.ok, true, firstStaged.message);

    latestRelease = '3.0.0';
    fs.writeFileSync(publishedVersionFile, '3.0.0');
    const secondStaged = await lane.applyUpdate();
    assert.equal(secondStaged.ok, true, secondStaged.message);
    assert.equal(lane.getJournal().state, 'staged');
    assert.equal(lane.getJournal().toVersion, '3.0.0');
    assert.equal(fs.readFileSync(versionFile, 'utf8'), '3.0.0');

    const sameAgain = await lane.applyUpdate();
    assert.equal(sameAgain.reason, 'already-staged');

    latestRelease = '4.0.0';
    const notYetPublished = await lane.applyUpdate();
    assert.equal(notYetPublished.ok, false);
    assert.equal(lane.getJournal().state, 'staged', 'a failed newer download lost the update that was ready');
    assert.equal(lane.getJournal().toVersion, '3.0.0');

    await lane.handOffStagedUpdate();
    assert.equal(lane.getJournal().state, 'succeeded');
    assert.deepEqual(downloadReports.map(({ duration_ms: _durationMs, ...report }) => report), [
      { target_version: '2.0.0', outcome: 'ready', failure_kind: 'none', attempt: 1, replaced_waiting: false, kept_waiting: false },
      { target_version: '3.0.0', outcome: 'ready', failure_kind: 'none', attempt: 1, replaced_waiting: true, kept_waiting: false },
      { target_version: '4.0.0', outcome: 'failed', failure_kind: 'binaries-pending', attempt: 1, replaced_waiting: false, kept_waiting: true },
    ]);
    await lane.stop();

    const delivered: { report: UpdateInstallReport; eventId: string }[] = [];
    const startNext = (runningVersion: string, isReceived: boolean) => sendInstallReport({
      filePath: installRecordPath,
      runningVersion,
      deliver: async (report, eventId) => {
        delivered.push({ report, eventId });
        return isReceived;
      },
    });
    await startNext('2.0.0', false);
    await startNext('3.0.0', true);
    await startNext('3.0.0', true);
    assert.deepEqual(delivered.map(({ report }) => [report.outcome, report.failure_kind]), [['failed', 'old-version-running'], ['succeeded', 'none']]);
    assert.equal(delivered[0].eventId, delivered[1].eventId);

    for (const { contents, expected } of [
      { contents: { v: 1, id: delivered[0].eventId, targetVersion: '3.0.0', readyAtMs: 0, fieldFromALaterRelease: true }, expected: 'none' },
      { contents: { v: 1, id: delivered[0].eventId, targetVersion: '3.0.0', readyAtMs: 0, failureKind: 'kind-from-a-later-release' }, expected: 'other' },
    ]) {
      fs.writeFileSync(installRecordPath, JSON.stringify(contents));
      await startNext('3.0.0', true);
      assert.equal(delivered.at(-1)?.report.failure_kind, expected);
    }
  } finally {
    await lane.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a release whose download keeps failing is tried less and less often, not every 15 minutes', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  let nowMs = 0;
  let downloadCount = 0;
  const updateCheck = createBackendUpdateCheck({
    config: { checkForUpdates: true, updateChannel: 'release' },
    currentVersion: '1.0.0',
    platform: 'linux',
    checkForUpdate: async () => checkedStatus('2.0.0'),
    getBinaryUpdaterPath: () => '/opt/glimmervoid-update',
    downloadUpdate: async () => {
      downloadCount += 1;
      return { ok: false, reason: 'build-failed', message: 'build failed' };
    },
    broadcastControl: () => {},
    logger: { log: () => {} },
    now: () => nowMs,
  });
  updateCheck.start();
  await settle();
  for (let checkNumber = 0; checkNumber < 96; checkNumber += 1) {
    nowMs += FIFTEEN_MINUTES_MS;
    context.mock.timers.tick(FIFTEEN_MINUTES_MS);
    await settle();
  }
  updateCheck.stop();
  assert.equal(downloadCount, 7);
});
