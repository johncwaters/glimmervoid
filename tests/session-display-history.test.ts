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
const FOLLOWING_SESSION_ID = '88888888-2222-3333-4444-555555555555';
const SILENT_PORT = 4321;
const REMOVED_SESSION_ID = '99999999-2222-3333-4444-555555555555';

function startServer(workDir: string) {
  const warnings: string[] = [];
  let arePortsAnswering = true;
  const quietLogger = { warn: (warning: string) => { warnings.push(warning); } };
  const displays = createSessionDisplays({
    broadcastControl: () => {},
    isSessionLive: () => true,
    ingestFile: (sourcePath, sessionId) => whiteboards.assets.ingestFile(sourcePath, sessionId),
    memberPathsOf: (assetId) => whiteboards.assets.memberPathsOf(assetId),
    previewBasePathOf: () => '/preview/',
    probePreview: async () => (arePortsAnswering ? null : { problem: 'nothing answers on that port', isBaseProblem: false }),
    onShownPortsChanged: () => {},
    dashboardOrigin: () => 'http://localhost',
    keptViewsFolder: path.join(workDir, 'displays'),
    logger: quietLogger,
  });
  const whiteboards = createWhiteboardWiring({ boardsRoot: path.join(workDir, 'boards'), displayAssetIds: () => displays.assetIds(), logger: { ...console, ...quietLogger } });
  const shownState = (sessionId = SESSION_ID) => displays.snapshotMessage().sessions[sessionId];
  const showPage = (title: string, sessionId = SESSION_ID) => displays.handle({ id: sessionId, cwd: workDir }, { command: 'show', title, root: 'page', elements: { page: { type: 'page', path: 'card.html', alt: title } } });
  return { warnings, displays, whiteboards, shownState, showPage, stopAnsweringPorts: () => { arePortsAnswering = false; }, stop: async () => { await displays.stop(); await whiteboards.close(); } };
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

test('display restore brings back what was closed, cleared or replaced, and says when it cannot', async (t) => {
  const workDir = await createWorkDir();
  const run = startServer(workDir);
  t.after(async () => {
    await run.stop();
    await fs.rm(workDir, { recursive: true, force: true });
  });
  await run.whiteboards.loaded;
  const caller = { id: SESSION_ID, cwd: workDir };
  const restore = (stepsBack?: number) => run.displays.handle(caller, { command: 'restore', stepsBack });
  const visibleTitle = () => {
    const state = run.shownState();
    return state?.display && state.display.postedAt > (state.closedAt ?? 0) ? state.display.title : null;
  };
  assert.equal((await restore()).ok, false);
  await run.showPage('First');
  await run.displays.handle(caller, { command: 'show', title: 'App', root: 'app', elements: { app: { type: 'page', port: SILENT_PORT, alt: 'App' } } });
  run.displays.close(SESSION_ID, Number.MAX_SAFE_INTEGER);
  assert.equal(visibleTitle(), null);
  run.stopAnsweringPorts();
  const closedRestore = await restore();
  assert.equal(visibleTitle(), 'App');
  assert.match(JSON.stringify(closedRestore), /nothing answers on that port"/);
  await run.displays.handle(caller, { command: 'clear' });
  assert.equal(visibleTitle(), null);
  await restore();
  assert.equal(visibleTitle(), 'App');
  await restore(1);
  assert.equal(visibleTitle(), 'First');
  const loadingShow = run.showPage('Loading');
  assert.equal((await restore(1)).ok, false);
  await loadingShow;
  assert.equal(visibleTitle(), 'Loading');
});

test('a restart keeps the shown view, stepped back to or not, with its page file through the sweep, follows the file of the newest view only, and drops the views of a session that is gone', async (t) => {
  const workDir = await createWorkDir();
  const firstRun = startServer(workDir);
  await firstRun.whiteboards.loaded;
  await firstRun.showPage('Card');
  await firstRun.showPage('Newer card');
  await firstRun.showPage('Following', FOLLOWING_SESSION_ID);
  assert.equal(firstRun.displays.reopen(SESSION_ID, 'newer'), true);
  assert.equal(firstRun.shownState()?.display?.title, 'Newer card');
  assert.equal(firstRun.displays.reopen(SESSION_ID, 'older'), true);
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
  assert.deepEqual([shownBefore?.display?.title, shownBefore?.olderCount, shownBefore?.newerCount], ['Card', 0, 1]);
  assert.equal(secondRun.whiteboards.assets.has(shownAsset), true);
  assert.equal(secondRun.shownState(REMOVED_SESSION_ID), undefined);
  assert.equal(secondRun.whiteboards.assets.has(goneAsset), false);

  await fs.writeFile(path.join(workDir, 'card.html'), '<!doctype html><p>second</p>');
  await waitFor(() => pageAssetOf(secondRun.shownState(FOLLOWING_SESSION_ID)) !== shownAsset, 'the restored newest page follows its file', 10_000);
  const savedAsset = pageAssetOf(secondRun.shownState(FOLLOWING_SESSION_ID));
  secondRun.displays.reopen(SESSION_ID, 'newest');
  await waitFor(() => pageAssetOf(secondRun.shownState()) === savedAsset, 'the newest page follows its file again', 10_000);
  await secondRun.showPage('Later card', FOLLOWING_SESSION_ID);
  secondRun.displays.reopen(SESSION_ID, 'older');
  for (const text of ['third', 'fourth']) {
    const assetBeforeSave = pageAssetOf(secondRun.shownState(FOLLOWING_SESSION_ID));
    await fs.writeFile(path.join(workDir, 'card.html'), `<!doctype html><p>${text}</p>`);
    await waitFor(() => pageAssetOf(secondRun.shownState(FOLLOWING_SESSION_ID)) !== assetBeforeSave, `the followed page shows the ${text} save`, 10_000);
  }
  assert.equal(pageAssetOf(secondRun.shownState()), shownAsset);
});
