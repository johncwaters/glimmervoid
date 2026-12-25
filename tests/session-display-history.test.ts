import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSessionDisplays } from '../server/session/session-displays.ts';
import { createWhiteboardWiring } from '../server/whiteboard/whiteboard-wiring.ts';
import { waitFor } from './helpers/wait-for.ts';

const SESSION_ID = '11111111-2222-3333-4444-555555555555';
const BLOCKED_SESSION_ID = '77777777-2222-3333-4444-555555555555';
const REMOVED_SESSION_ID = '99999999-2222-3333-4444-555555555555';

function startServer(workDir: string) {
  const warnings: string[] = [];
  const quietLogger = { warn: (warning: string) => { warnings.push(warning); } };
  const displays = createSessionDisplays({
    broadcastControl: () => {},
    isSessionLive: () => true,
    ingestFile: (sourcePath, sessionId) => whiteboards.assets.ingestFile(sourcePath, sessionId),
    memberPathsOf: (assetId) => whiteboards.assets.memberPathsOf(assetId),
    previewBasePathOf: () => '/preview/',
    probePreview: async () => null,
    onShownPortsChanged: () => {},
    dashboardOrigin: () => 'http://localhost',
    keptViewsFolder: path.join(workDir, 'displays'),
    logger: quietLogger,
  });
  const whiteboards = createWhiteboardWiring({ boardsRoot: path.join(workDir, 'boards'), displayAssetIds: () => displays.assetIds(), logger: { ...console, ...quietLogger } });
  const shownState = (sessionId = SESSION_ID) => displays.snapshotMessage().sessions[sessionId];
  const showPage = (title: string, sessionId = SESSION_ID) => displays.handle({ id: sessionId, cwd: workDir }, { command: 'show', title, root: 'page', elements: { page: { type: 'page', path: 'card.html', alt: title } } });
  return { warnings, displays, whiteboards, shownState, showPage, stop: async () => { await displays.stop(); await whiteboards.close(); } };
}

function pageAssetOf(state: ReturnType<ReturnType<typeof startServer>['shownState']>): string {
  const element = state?.display?.elements.page;
  assert.ok(element?.type === 'page' && element.source.kind === 'file');
  return element.source.asset;
}

async function createWorkDir(): Promise<string> {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'display-history-'));
  await fs.writeFile(path.join(workDir, 'card.html'), '<!doctype html><p>first</p>');
  return workDir;
}

test('kept views that fail to read or write once are not lost, and neither are their page files', async (t) => {
  const workDir = await createWorkDir();
  t.after(() => fs.rm(workDir, { recursive: true, force: true }));
  const keptPath = path.join(workDir, 'displays', `${SESSION_ID}.json`);
  const firstRun = startServer(workDir);
  await firstRun.whiteboards.loaded;
  await firstRun.showPage('Card');
  const blockedPath = path.join(workDir, 'displays', `${BLOCKED_SESSION_ID}.json`);
  await fs.mkdir(blockedPath, { recursive: true });
  await firstRun.displays.handle({ id: BLOCKED_SESSION_ID, cwd: workDir }, { command: 'show', title: 'Blocked', root: 'count', elements: { count: { type: 'metric', label: 'Count', value: 1 } } });
  await waitFor(() => firstRun.warnings.some((warning) => warning.includes('were not saved')), 'the first write fails');
  await fs.rmdir(blockedPath);
  const shownAsset = pageAssetOf(firstRun.shownState());
  await firstRun.stop();

  const setAsidePath = path.join(workDir, 'set-aside.json');
  await fs.rename(keptPath, setAsidePath);
  await fs.mkdir(keptPath);
  const unreadRun = startServer(workDir);
  await unreadRun.whiteboards.loaded;
  assert.equal(unreadRun.whiteboards.assets.has(shownAsset), true);
  await unreadRun.stop();

  await fs.rmdir(keptPath);
  await fs.rename(setAsidePath, keptPath);
  const readableRun = startServer(workDir);
  await readableRun.whiteboards.loaded;
  assert.equal(pageAssetOf(readableRun.shownState()), shownAsset);
  assert.equal(readableRun.shownState(BLOCKED_SESSION_ID)?.display?.title, 'Blocked');
  await readableRun.stop();
});

test('a restart keeps the shown view with its page file through the sweep, follows that file again, and drops the views of a session that is gone', async (t) => {
  const workDir = await createWorkDir();
  const firstRun = startServer(workDir);
  await firstRun.whiteboards.loaded;
  await firstRun.showPage('Card');
  await fs.writeFile(path.join(workDir, 'gone.html'), '<!doctype html><p>gone</p>');
  await firstRun.displays.handle({ id: REMOVED_SESSION_ID, cwd: workDir }, { command: 'show', title: 'Gone', root: 'page', elements: { page: { type: 'page', path: 'gone.html', alt: 'Gone' } } });
  const shownAsset = pageAssetOf(firstRun.shownState());
  const goneAsset = pageAssetOf(firstRun.shownState(REMOVED_SESSION_ID));
  const shownBefore = firstRun.shownState();
  await firstRun.stop();

  const secondRun = startServer(workDir);
  t.after(async () => {
    await secondRun.stop();
    await fs.rm(workDir, { recursive: true, force: true });
  });
  await secondRun.displays.forgetClosedSessions((sessionId) => sessionId === REMOVED_SESSION_ID);
  await secondRun.whiteboards.loaded;
  assert.deepEqual(secondRun.shownState(), shownBefore);
  assert.equal(secondRun.whiteboards.assets.has(shownAsset), true);
  assert.equal(secondRun.shownState(REMOVED_SESSION_ID), undefined);
  assert.equal(secondRun.whiteboards.assets.has(goneAsset), false);

  await fs.writeFile(path.join(workDir, 'card.html'), '<!doctype html><p>second</p>');
  await waitFor(() => pageAssetOf(secondRun.shownState()) !== shownAsset, 'the restored page follows its file', 10_000);
});
