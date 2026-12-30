import './helpers/isolate-home.ts';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { glimmervoidStatePath } from '../server/glimmervoid-state.ts';
import { isRecord } from '../shared/coerce.ts';
import type { ServerMessage } from '../shared/contracts/control-messages.ts';
import type { SessionDisplayState } from '../shared/contracts/session-displays.ts';
import { closeSocket, dashboardClient, openRecordingSocket, waitForMessage } from './helpers/dashboard-ws.ts';
import { AGENT_DEADLINE_MS, PACK_AGENT_ID, post, restartableServer, sessionOf } from './helpers/restartable-server.ts';
import { waitFor } from './helpers/wait-for.ts';

type Step = [id: string, label: string, status?: string];

const checklistOf = (steps: readonly Step[], isInteractive = true) => ({ type: 'checklist', interactive: isInteractive, items: steps.map(([id, label, status = 'todo']) => ({ id, label, status })) });

async function openDashboardOf(port: number) {
  const socket = await openRecordingSocket<ServerMessage>(await dashboardClient(port));
  let requestCount = 0;
  const ask = async (type: string, body: object): Promise<{ ok: unknown; error: unknown }> => {
    requestCount += 1;
    const requestId = `ask-${requestCount}`;
    socket.ws.send(JSON.stringify({ type, id: 'lead', requestId, ...body }));
    const reply: Record<string, unknown> = await waitForMessage(socket, (frame) => 'requestId' in frame && frame.requestId === requestId, `the reply to ${type}`);
    return { ok: reply.ok, error: reply.error };
  };
  const displayNow = async (): Promise<SessionDisplayState | undefined> => {
    const fresh = await openRecordingSocket<ServerMessage>(await dashboardClient(port));
    const snapshot = await waitForMessage(fresh, (frame) => frame.type === 'session-displays-snapshot', 'the displays snapshot');
    await closeSocket(fresh.ws);
    return snapshot.type === 'session-displays-snapshot' ? snapshot.sessions.lead : undefined;
  };
  return { ask, displayNow, close: () => closeSocket(socket.ws) };
}

async function openServer(testContext: TestContext) {
  const server = await restartableServer(testContext, () => ({}), PACK_AGENT_ID);
  const start = async () => {
    const backend = await server.boot();
    const lead = sessionOf(backend, 'lead');
    await lead.start();
    await waitFor(() => lead.ptyProcess !== null, 'the agent runs', AGENT_DEADLINE_MS);
    return { backend, lead, dashboard: await openDashboardOf(server.port()) };
  };
  let live = await start();
  const showElements = async (elements: Record<string, unknown>): Promise<string> => {
    const shown = await post(live.backend, live.lead, 'display', { command: 'show', title: 'Status', root: 'main', elements: { main: { type: 'stack', children: Object.keys(elements) }, ...elements } });
    assert.ok(shown.ok === true && typeof shown.note === 'string', JSON.stringify(shown));
    return shown.note;
  };
  return {
    showElements,
    show: (steps: readonly Step[], elementId = 'needs') => showElements({ [elementId]: checklistOf(steps) }),
    check: (itemId: string, label: string, isChecked = true, elementId = 'needs') => live.dashboard.ask('session-display-check', { elementId, itemId, label, isChecked }),
    send: (checkedIds: string[]) => live.dashboard.ask('session-display-answer', { elementId: 'needs', submission: { kind: 'checklist', checkedIds } }),
    showOlder: () => live.dashboard.ask('session-display-reopen', { view: 'older' }),
    statuses: async (elementId = 'needs') => {
      const element = (await live.dashboard.displayNow())?.display?.elements[elementId];
      assert.ok(element?.type === 'checklist');
      return Object.fromEntries(element.items.map((item) => [item.label, item.status]));
    },
    restart: async (whileStopped: () => void) => {
      await live.dashboard.close();
      await server.stop();
      whileStopped();
      live = await start();
    },
  };
}

test('a mark the operator makes outlives the agent showing its view again, a restart and an older view, and the agent is told', async (testContext) => {
  const { showElements, show, check, statuses, showOlder, restart } = await openServer(testContext);
  assert.doesNotMatch(await show([['login', 'Log in'], ['grade', 'Grade', 'done'], ['mint', 'Mint']]), /checklist marks/);
  assert.equal((await check('login', 'Log in')).ok, true);
  assert.equal((await check('grade', 'Grade', false)).ok, true);
  await showElements({ other: { type: 'text', text: 'Nothing to check here.' } });
  assert.match(await show([['login', 'Log in'], ['grade', 'Grade', 'done'], ['mint', 'Mint', 'doing']]), /grade unchecked, login checked/);
  const marked = { 'Log in': 'done', Grade: 'todo', Mint: 'doing' };
  assert.deepEqual(await statuses(), marked);
  assert.deepEqual(await check('login', 'Sign in'), { ok: false, error: 'That step changed; check it again' });
  await show([['login', 'Log in'], ['grade', 'Grade', 'done'], ['mint', 'Mint', 'doing']]);
  await restart(() => {
    const keptPath = path.join(glimmervoidStatePath('displays'), 'lead.json');
    const kept: unknown = JSON.parse(fs.readFileSync(keptPath, 'utf8'));
    assert.ok(isRecord(kept) && Array.isArray(kept.operatorMarks));
    const marksOfLaterRelease = kept.operatorMarks.map((mark: object) => ({ ...mark, madeBy: 'a later release' }));
    fs.writeFileSync(keptPath, JSON.stringify({ ...kept, operatorMarks: [...marksOfLaterRelease, { elementId: 'needs' }] }));
  });
  assert.deepEqual(await statuses(), marked);
  assert.equal((await showOlder()).ok, true);
  assert.deepEqual(await statuses(), marked);
});

test('a mark follows its step through renumbered ids, a reworded label, a renamed list and an unrelated repeated label', async (testContext) => {
  const { show, check, statuses } = await openServer(testContext);
  await show([['step-1', 'Log in'], ['step-2', 'Grade'], ['step-3', 'Mint']]);
  await check('step-2', 'Grade');
  await show([['step-1', 'Grade'], ['step-2', 'Mint']]);
  assert.deepEqual(await statuses(), { Grade: 'done', Mint: 'todo' });
  await show([['step-1', 'Grade the 100 paragraphs'], ['step-2', 'Mint']]);
  assert.deepEqual(await statuses(), { 'Grade the 100 paragraphs': 'done', Mint: 'todo' });
  await show([['a', 'Grade the 100 paragraphs'], ['b', 'Mint']], 'todo-list');
  assert.deepEqual(await statuses('todo-list'), { 'Grade the 100 paragraphs': 'done', Mint: 'todo' });
  await show([['s1', 'Run tests'], ['s2', 'Deploy'], ['s3', 'Run tests']], 'release');
  await check('s2', 'Deploy', true, 'release');
  await check('s1', 'Run tests', true, 'release');
  await show([['s2', 'Run tests'], ['s3', 'Deploy']], 'release');
  assert.deepEqual(await statuses('release'), { 'Run tests': 'todo', Deploy: 'done' });
});

test('a mark never lands on another step, a new list with the same ids, a sibling checklist, or a read-only list', async (testContext) => {
  const { show, showElements, check, statuses } = await openServer(testContext);
  await show([['step-1', 'Log in'], ['step-2', 'Grade'], ['step-3', 'Mint']]);
  await check('step-1', 'Log in');
  assert.doesNotMatch(await show([['step-1', 'Grade'], ['step-2', 'Mint']]), /checklist marks/);
  assert.deepEqual(await statuses(), { Grade: 'todo', Mint: 'todo' });
  await show([['step-1', 'Tag the release'], ['step-2', 'Publish']]);
  assert.deepEqual(await statuses(), { 'Tag the release': 'todo', Publish: 'todo' });
  const run = checklistOf([['run', 'Run migrations']]);
  await showElements({ staging: run, prod: run });
  await check('run', 'Run migrations', true, 'staging');
  await showElements({ prod: run });
  assert.deepEqual(await statuses('prod'), { 'Run migrations': 'todo' });
  await showElements({ staging: run, prod: run });
  assert.deepEqual([await statuses('staging'), await statuses('prod')], [{ 'Run migrations': 'done' }, { 'Run migrations': 'todo' }]);
  await showElements({ staging: checklistOf([['run', 'Run migrations', 'blocked']], false) });
  assert.deepEqual(await statuses('staging'), { 'Run migrations': 'blocked' });
  const backup = checklistOf([['backup', 'Back up']]);
  await showElements({ everywhere: backup });
  await check('backup', 'Back up', true, 'everywhere');
  await showElements({ east: backup, west: backup });
  assert.deepEqual([await statuses('east'), await statuses('west')], [{ 'Back up': 'todo' }, { 'Back up': 'todo' }]);
});

test('sending a checklist keeps its checks, frees its unchecked steps, and leaves marks on another list with its id', async (testContext) => {
  const { show, check, send, showOlder, statuses } = await openServer(testContext);
  await show([['login', 'Log in'], ['grade', 'Grade']]);
  await check('login', 'Log in');
  await show([['tag', 'Tag'], ['publish', 'Publish', 'done']]);
  await check('tag', 'Tag');
  await check('publish', 'Publish', false);
  assert.equal((await send(['tag'])).ok, true);
  assert.deepEqual(await check('publish', 'Publish'), { ok: false, error: 'This checklist has already been submitted' });
  await show([['tag', 'Tag'], ['publish', 'Publish', 'done']]);
  assert.deepEqual(await statuses(), { Tag: 'done', Publish: 'done' });
  await show([['login', 'Log in'], ['grade', 'Grade']]);
  assert.deepEqual(await statuses(), { 'Log in': 'done', Grade: 'todo' });
  await show([['login', 'Log in'], ['grade', 'Grade']]);
  await check('login', 'Log in', false);
  assert.equal((await send([])).ok, true);
  assert.equal((await showOlder()).ok, true);
  assert.deepEqual(await statuses(), { 'Log in': 'todo', Grade: 'todo' });
});
