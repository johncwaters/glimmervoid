import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from '../server/child-process-safe.ts';

import { buildHookSettings } from '../detection/settings-injector.ts';
import { hasHelperStoppedWithin } from '../server/detached-helper.ts';
import { glimmervoidStatePath } from '../server/glimmervoid-state.ts';
import { getAdapter } from '../session/adapters/index.ts';
import { notifyCycleOf } from '../session/session-notify-cycle.ts';
import type { Session } from '../session/sessions.ts';
import { AgentReadReply } from '../shared/contracts/session.ts';
import { AGENT_LAUNCH_VERSION, SESSION_HANDOVER_VERSION, SessionHandover } from '../shared/contracts/session-handover.ts';
import { SpawnedChildFile } from '../shared/contracts/spawned-children.ts';
import { HOME_OWNER_KEEPER_FOLDER_NAME, TERMINAL_KEEPER_ADDRESS_FILE_NAME, TERMINAL_KEEPER_LOCK_FILE_NAME, TerminalKeeperAddress } from '../shared/contracts/terminal-keeper.ts';
import { CHILD_NEWS_TURN_EVENT } from '../shared/glimmervoid-lines.ts';
import { STATES } from '../shared/states.ts';
import { closeSocket, dashboardClient, openRecordingSocket } from './helpers/dashboard-ws.ts';
import { git } from './helpers/git-fixture.ts';
import { agentIngressBase } from './helpers/lanes.ts';
import type { Backend } from './helpers/lanes.ts';
import { installRestartableClaude } from './helpers/restartable-claude.ts';
import { AGENT_DEADLINE_MS, PACK_AGENT_ID, post, restartableServer, sessionOf, workingLead } from './helpers/restartable-server.ts';
import { waitFor } from './helpers/wait-for.ts';
import { digestOf } from './helpers/wire-shape-digest.ts';

const readAll = async (backend: Backend, session: Session): Promise<string[]> => AgentReadReply.parse(await post(backend, session, 'read', {})).channels.flatMap(({ entries }) => entries.map(({ text }) => text));

const recordFolder = () => glimmervoidStatePath('spawned-children');
const recordText = () => (fs.existsSync(recordFolder()) ? fs.readdirSync(recordFolder()).filter((fileName) => fileName.endsWith('.json')).map((fileName) => fs.readFileSync(path.join(recordFolder(), fileName), 'utf8')).join('\n') : '');

const keepersFolder = () => glimmervoidStatePath('terminal-keeper');
const keeperFolder = () => path.join(keepersFolder(), HOME_OWNER_KEEPER_FOLDER_NAME);
const keeperPid = (): number => TerminalKeeperAddress.parse(JSON.parse(fs.readFileSync(path.join(keeperFolder(), TERMINAL_KEEPER_ADDRESS_FILE_NAME), 'utf8'))).pid;
const parentPidOf = (pid = 0): number => Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }));

const SHIPPED_HANDOVER = { version: 2, digest: '4bb8d452ab99db06' };
const SHIPPED_LAUNCH = { version: 2, digest: '2101db404dca21e4' };

const reportHook = async (backend: Backend, session: Session, event: string, payload: object): Promise<void> => {
  const reply = await fetch(`${await agentIngressBase(backend)}/hook/${session.id}/${event}?t=${session._hooks.handover().token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: session.resumeSessionId, ...payload }) });
  assert.equal(reply.status, 200, `${event} is taken`);
};

function unrepeatedFactsOf(session: Session) {
  const { launchedBackgroundTasks, serviceShellIds } = session.backgroundTracking.inspectWork();
  const prompt = session.terminalPrompt.current();
  return {
    tasks: [...launchedBackgroundTasks.keys()], services: [...serviceShellIds], usageLimit: session._usageLimit,
    prompt: prompt && { ...prompt, promptId: '' }, openAsks: session.terminalPrompt.openAsks(), notifyCycle: notifyCycleOf(session).record(),
  };
}

function agentLaunchDigest(variableNames: readonly string[]): string {
  const claudeSettings = JSON.stringify(buildHookSettings({ port: 1, glimmervoidId: 'session', token: 'token', observeToolCalls: true, planLimits: true }));
  const agentNames = [...new Set(variableNames)].filter((name) => /^GLIMMERVOID_(?!TEST_|HOME$|CONFIG$|TELEMETRY$)/.test(name)).toSorted();
  const antigravityHooks = getAdapter('antigravity')?.hooks?.describeInstalledHooks?.({ hookTools: [], observeToolCalls: true });
  const launchText = JSON.stringify([claudeSettings, getAdapter('codex')?.hooks?.injection, antigravityHooks, agentNames]).replaceAll(path.dirname(import.meta.dirname), '');
  return createHash('sha256').update(launchText).digest('hex').slice(0, 16);
}

async function whileUnwritable<Outcome>(act: () => Promise<Outcome>): Promise<Outcome> {
  const asidePath = `${recordFolder()}.aside`;
  fs.renameSync(recordFolder(), asidePath);
  fs.writeFileSync(recordFolder(), '');
  try {
    return await act();
  } finally {
    fs.rmSync(recordFolder());
    fs.renameSync(asidePath, recordFolder());
  }
}

test('spawned sessions come back after a server restart with their parent, worktree, conversation and unread messages', async (testContext) => {
  const { folder, editConfig, launches, boot, stop, port } = await restartableServer(testContext, installRestartableClaude);
  const launchOf = (conversationId: string | null, isResumed: boolean) => launches().findIndex((launch) => launch.conversationId === conversationId && launch.isResumed === isResumed);

  const before = await boot();
  const { lead, spawnChild } = await workingLead(before);
  const idlerId = await spawnChild('idler', 'Look around, then stop');
  assert.ok(recordText().includes(idlerId), 'an answered spawn is already saved');
  const workerId = await spawnChild('worker', 'Build the index');
  const unsavedId = await spawnChild('unsaved', 'Build with no transcript');
  await spawnChild('ender', 'Report, then quit');
  const packedId = await spawnChild('packed', 'Build with a pack', PACK_AGENT_ID);
  const worker = sessionOf(before, workerId);
  const idler = sessionOf(before, idlerId);
  await waitFor(() => worker.state === STATES.RUNNING && idler.isBetweenTurns() && idler.resumeSessionId !== null && sessionOf(before, unsavedId).state === STATES.RUNNING, 'the children took their prompts', AGENT_DEADLINE_MS);
  await waitFor(() => before.getSession(workerId) !== null && launches().some(({ prompt }) => prompt.startsWith('Report')), 'the ender ran', AGENT_DEADLINE_MS);
  const { conversationId: workerConversationId, cwd: workerFolder } = launches().find(({ prompt }) => prompt.startsWith('Build the index')) ?? assert.fail('the worker never launched');
  git(['switch', '-q', '-c', 'fix/index'], workerFolder);
  fs.writeFileSync(path.join(workerFolder, 'half-done.txt'), 'half');
  await post(before, worker, 'send', { words: ['halfway there'] });
  assert.ok(recordText().includes('halfway there'), 'an answered message is already saved');
  const [unsavedMessage, unsavedSpawn] = await whileUnwritable(async () => [
    await post(before, worker, 'send', { words: ['said while the disk was full'] }), await post(before, lead, 'spawn', { name: 'untracked', prompt: 'Build it' }),
  ]);
  assert.match(JSON.stringify(unsavedMessage), /"ok":false.*a restart before it is read would lose it/);
  assert.match(JSON.stringify(unsavedSpawn), /"ok":false.*nothing was spawned, because a restart now would lose track of it/);
  assert.ok(!JSON.stringify(await post(before, lead, 'sessions', {})).includes('untracked'), 'a spawn that cannot be saved leaves no session');
  let isSpawnAnswered = false;
  const earlySpawn = post(before, lead, 'spawn', { name: 'early', prompt: 'Build it early' }).finally(() => { isSpawnAnswered = true; });
  await waitFor(async () => {
    const reply = JSON.stringify(await post(before, lead, 'send', { words: ['early agent', 'and test it'] }));
    assert.ok(isSpawnAnswered || !reply.includes('"ok":true'), 'no message is taken for a session that a restart would lose');
    return isSpawnAnswered;
  }, 'the early spawn is answered', AGENT_DEADLINE_MS);
  assert.equal((await earlySpawn).ok, true);
  assert.equal((await post(before, lead, 'send', { words: ['worker agent', 'also write docs'] })).ok, true);
  await waitFor(() => recordText().includes('"isSettled": true'), 'the end of the ender is recorded', AGENT_DEADLINE_MS);
  const idlerConversationId = idler.resumeSessionId;
  assert.equal(parentPidOf(worker._liveAgentHandle()?.pid), keeperPid(), 'the keeper holds the terminal of a session');
  await stop();
  assert.ok(await hasHelperStoppedWithin(path.join(keeperFolder(), TERMINAL_KEEPER_LOCK_FILE_NAME), AGENT_DEADLINE_MS), 'a stop leaves no keeper behind');

  const after = await boot();
  const returnedWorker = sessionOf(after, workerId);
  const returnedLead = sessionOf(after, 'lead');
  assert.deepEqual([returnedWorker.name, returnedWorker.configuredName, returnedWorker.parent?.sessionId, returnedWorker.worktreeDir], ['Build the index', 'worker agent', 'lead', workerFolder]);
  assert.equal(fs.readFileSync(path.join(workerFolder, 'half-done.txt'), 'utf8'), 'half');
  assert.equal(sessionOf(after, packedId).agentId, PACK_AGENT_ID);
  await waitFor(() => launchOf(workerConversationId, true) !== -1 && launchOf(idlerConversationId, true) !== -1 && launches().filter(({ prompt }) => prompt.includes('no transcript')).length === 2, `the children resumed: ${JSON.stringify(launches())}`, AGENT_DEADLINE_MS);
  assert.ok(launchOf(workerConversationId, true) < launchOf(idlerConversationId, true), 'a mid-turn session starts before an idle one');
  assert.match(returnedWorker.pendingResumeNote() ?? '', /carry on with the task/);
  assert.match(returnedLead.pendingResumeNote() ?? '', /sessions you spawned are still yours/);
  assert.equal(sessionOf(after, idlerId).pendingResumeNote(), null);
  assert.equal(launches()[launchOf(idlerConversationId, true)].prompt, '', 'an idle child is not briefed again');
  assert.match(launches().filter(({ prompt }) => prompt.includes('no transcript'))[1].prompt, /restarted before this conversation was saved.*\n\nBuild with no transcript/);

  const news = await readAll(after, returnedLead);
  for (const text of ['halfway there', 'final report']) assert.equal(news.filter((entry) => entry === text).length, 1, `${text} arrives once: ${JSON.stringify(news)}`);
  assert.deepEqual(await readAll(after, returnedWorker), ['also write docs']);
  await stop();

  const resumeRefusal = path.join(folder, 'bin', 'refuse-resume');
  fs.writeFileSync(resumeRefusal, '');
  const refused = await boot();
  await waitFor(() => sessionOf(refused, workerId).state === STATES.FAILED, 'the worker could not start again', AGENT_DEADLINE_MS);
  assert.match((await readAll(refused, sessionOf(refused, 'lead'))).join('\n'), /worker agent did not start again after Glimmervoid restarted/);
  await stop();
  fs.rmSync(resumeRefusal);

  const workerRecordPath = path.join(recordFolder(), fs.readdirSync(recordFolder()).find((fileName) => fileName.includes(workerId)) ?? assert.fail('the worker has no record'));
  const workerRecord = JSON.parse(fs.readFileSync(workerRecordPath, 'utf8'));
  workerRecord.child.project.questionManagerOn = true;
  fs.writeFileSync(workerRecordPath, JSON.stringify(workerRecord));
  editConfig((config) => { config.autoResume = false; });
  fs.rmSync(keepersFolder(), { recursive: true });
  fs.writeFileSync(keepersFolder(), 'no keeper can start here');
  const paused = await boot();
  assert.equal(sessionOf(paused, workerId).state, STATES.DORMANT);
  assert.ok(!(await readAll(paused, sessionOf(paused, 'lead'))).some((text) => ['halfway there', 'final report'].includes(text)), 'read messages do not come back');
  const { ws: dashboard } = await openRecordingSocket(await dashboardClient(port()));
  dashboard.send(JSON.stringify({ type: 'start-session', id: workerId }));
  await waitFor(() => sessionOf(paused, workerId).hasLivePty, 'the operator starts a spawned session that came back stopped', AGENT_DEADLINE_MS);
  await waitFor(() => launches().at(-1)?.conversationId === workerConversationId, 'the worker opened its conversation', AGENT_DEADLINE_MS);
  assert.equal(launches().at(-1)?.prompt, '', 'a reopened conversation is not briefed again');
  await closeSocket(dashboard);
  await stop();

  editConfig((config) => { config.projects = []; });
  const withoutLead = await boot();
  assert.equal(withoutLead.getSession(workerId), null, 'a child whose parent is gone does not come back');
  assert.ok(fs.existsSync(path.join(workerFolder, 'half-done.txt')), 'its unsaved work stays on disk');
  await stop();
  assert.equal(recordText(), '');
});

test('agents keep running through a server restart, and what they do meanwhile reaches the next server', async (testContext) => {
  const { folder, launches, typed, boot, stop } = await restartableServer(testContext, installRestartableClaude);
  const before = await boot();
  const { lead, spawnChild } = await workingLead(before);
  const workerId = await spawnChild('worker', 'Build the index');
  const finisherId = await spawnChild('finisher', 'Build the docs');
  const askerId = await spawnChild('asker', 'Build the site');
  const ids = ['lead', workerId, finisherId, askerId];
  await waitFor(() => ids.every((id) => sessionOf(before, id).state === STATES.RUNNING && sessionOf(before, id).resumeSessionId !== null), 'every agent is mid-turn', AGENT_DEADLINE_MS);
  const pidsOf = (backend: Backend) => ids.map((id) => sessionOf(backend, id)._liveAgentHandle()?.pid);
  const pidsBefore = pidsOf(before);
  const launchCount = launches().length;
  const finisherConversationId = sessionOf(before, finisherId).resumeSessionId;
  assert.equal((await post(before, lead, 'send', { words: ['worker agent', 'also write docs'] })).ok, true);
  const worker = sessionOf(before, workerId);
  await reportHook(before, worker, 'posttooluse', { tool_name: 'Bash', tool_input: { command: 'npm run dev' }, tool_response: { backgroundTaskId: 'dev-server' } });
  await reportHook(before, worker, 'posttooluse', { tool_name: 'Bash', tool_input: { command: 'npm run build' }, tool_response: { backgroundTaskId: 'build' } });
  worker._setUsageLimit({ resetsAtMs: Date.now() + 3_600_000, window: 'five_hour' });
  worker.emit(CHILD_NEWS_TURN_EVENT);
  const asker = sessionOf(before, askerId);
  await reportHook(before, asker, 'permissionrequest', { tool_name: 'Bash', tool_input: { command: 'npm publish' } });
  await waitFor(() => asker.terminalPrompt.current() !== null, 'the asker waits for an answer', AGENT_DEADLINE_MS);
  const factsBefore = [worker, asker].map(unrepeatedFactsOf);
  assert.deepEqual([factsBefore[0].tasks, factsBefore[0].services, factsBefore[0].notifyCycle.phase], [['build'], ['dev-server'], 'news-running']);

  await stop({ keepsAgents: true });
  const finishSignal = path.join(folder, 'bin', `finish-${finisherConversationId}`);
  fs.writeFileSync(finishSignal, '');
  await waitFor(() => fs.existsSync(`${finishSignal}.seen`), 'an agent finishes its turn with no server', AGENT_DEADLINE_MS);

  process.kill(keeperPid(), 'SIGSTOP');
  const after = await boot({ isOnNewPort: true });
  sessionOf(after, 'lead').deliver('typed before the agents are back', { when: 'ready', submit: true });
  const sentEarly = await post(after, sessionOf(after, 'lead'), 'send', { words: ['worker agent', 'sent before the agents are back'] }).finally(() => process.kill(keeperPid(), 'SIGCONT'));
  assert.equal(sentEarly.ok, true, JSON.stringify(sentEarly));
  await waitFor(() => ids.every((id) => sessionOf(after, id).hasLivePty), 'every agent is back', 3000);
  const [returnedLead, returnedWorker, returnedFinisher] = ids.map((id) => sessionOf(after, id));
  assert.deepEqual(pidsOf(after), pidsBefore);
  assert.deepEqual([workerId, askerId].map((id) => unrepeatedFactsOf(sessionOf(after, id))), factsBefore, 'what no hook or screen reports again is handed over');
  assert.equal(sessionOf(after, askerId).state, STATES.WAITING);
  assert.deepEqual([returnedLead.state, returnedWorker.state, returnedWorker.parent?.sessionId], [STATES.RUNNING, STATES.RUNNING, 'lead']);
  await waitFor(() => returnedFinisher.isBetweenTurns(), 'the turn end reported while no server ran is applied', AGENT_DEADLINE_MS);
  assert.match(returnedFinisher._output.snapshot().data, /restartable claude[\s\S]*finished alone/);
  assert.equal(returnedWorker.pendingResumeNote(), null);
  assert.deepEqual(await readAll(after, returnedWorker), ['also write docs', 'sent before the agents are back']);
  returnedWorker.write('typed after the restart');
  await waitFor(() => typed().some(({ conversationId, text }) => conversationId === returnedWorker.resumeSessionId && text.includes('typed after the restart')), 'typing reaches the same agent', AGENT_DEADLINE_MS);
  assert.equal(launches().length, launchCount, 'no agent was launched again');
  assert.deepEqual({ version: SESSION_HANDOVER_VERSION, digest: digestOf(SessionHandover) }, SHIPPED_HANDOVER, 'a changed handover raises SESSION_HANDOVER_VERSION, or a newer server misreads what an older one left');
  assert.deepEqual({ version: AGENT_LAUNCH_VERSION, digest: agentLaunchDigest(launches()[0].variableNames) }, SHIPPED_LAUNCH, 'a changed hook, relay or variable raises AGENT_LAUNCH_VERSION, or an agent an older server started keeps calling what is gone');

  await stop();
  assert.ok(await hasHelperStoppedWithin(path.join(keeperFolder(), TERMINAL_KEEPER_LOCK_FILE_NAME), AGENT_DEADLINE_MS), 'a stop still ends every agent');
});

test('after a restart a message starts a stopped session from its brief, and a missing agent is reported once and keeps its session until it is closed', async (testContext) => {
  const { folder, editConfig, launches, typed, removeAgentPack, boot, stop } = await restartableServer(testContext, installRestartableClaude);
  const before = await boot();
  const { spawnChild } = await workingLead(before);
  const unsavedId = await spawnChild('unsaved', 'Build with no transcript');
  const finishedId = await spawnChild('finished', 'Check with no transcript, then stop');
  const packedId = await spawnChild('packed', 'Build with a pack', PACK_AGENT_ID);
  await waitFor(() => sessionOf(before, unsavedId).state === STATES.RUNNING && sessionOf(before, finishedId).state === STATES.COMPLETE, 'the unsaved sessions took their briefs', AGENT_DEADLINE_MS);
  const packedFolder = sessionOf(before, packedId).worktreeDir ?? assert.fail('the packed session has no worktree');
  fs.writeFileSync(path.join(packedFolder, 'half-done.txt'), 'half');
  await stop();

  removeAgentPack();
  editConfig((config) => { config.autoResume = false; });
  fs.writeFileSync(path.join(folder, 'bin', 'finish-turns'), '');
  const paused = await boot();
  const pausedLead = sessionOf(paused, 'lead');
  const unsaved = sessionOf(paused, unsavedId);
  assert.deepEqual([pausedLead.state, unsaved.state], [STATES.DORMANT, STATES.DORMANT], 'the missing agent does not start the lead');
  assert.deepEqual(await post(paused, pausedLead, 'send', { words: ['unsaved agent', 'add tests too'] }), { ok: true });
  const unsavedLaunches = () => launches().filter(({ prompt }) => prompt.includes('Build with no transcript'));
  await waitFor(() => unsavedLaunches().length === 2, 'the message starts it from its brief', AGENT_DEADLINE_MS);
  await waitFor(() => typed().some(({ conversationId, text }) => conversationId === unsavedLaunches()[1].conversationId && text.includes('glimmervoid read')), 'it is told of the message once its brief is done', AGENT_DEADLINE_MS);
  assert.deepEqual(await readAll(paused, unsaved), ['add tests too']);
  assert.deepEqual(await readAll(paused, unsaved), []);
  assert.deepEqual(await post(paused, pausedLead, 'send', { words: ['finished agent', 'add tests too'] }), { ok: true });
  await waitFor(() => launches().some(({ prompt }) => /You had already finished a turn on it.*\n\nCheck with no transcript/.test(prompt)), 'a session that had finished its turn is told so with its brief', AGENT_DEADLINE_MS);

  const missingAgentNews = (news: string[]) => news.filter((text) => text.includes(`packed agent did not start again after Glimmervoid restarted: its agent ${PACK_AGENT_ID} is not installed`));
  const notStartedAgain = { ok: false, error: 'packed agent has not started again since Glimmervoid restarted, so nothing was sent' };
  assert.deepEqual(await post(paused, unsaved, 'send', { to: 'packed agent', words: ['carry on'] }), notStartedAgain);
  editConfig((config) => { config.projects = [{ id: 'lead', name: 'lead', path: path.join(folder, 'project'), dangerouslySkipPermissions: false }]; });
  await waitFor(() => sessionOf(paused, 'lead') !== pausedLead, 'new settings replace the lead', AGENT_DEADLINE_MS);
  const replacedLead = sessionOf(paused, 'lead');
  assert.equal(missingAgentNews(await readAll(paused, replacedLead)).length, 1);
  assert.deepEqual(await post(paused, replacedLead, 'send', { words: ['packed agent', 'carry on'] }), notStartedAgain);
  await stop();

  const rebooted = await boot();
  const rebootedLead = sessionOf(rebooted, 'lead');
  assert.deepEqual(missingAgentNews(await readAll(rebooted, rebootedLead)), [], 'one notice, however many restarts');
  assert.ok(recordText().includes(packedId));
  await rebootedLead.start();
  assert.partialDeepStrictEqual(await post(rebooted, rebootedLead, 'spawn', { name: 'packed', prompt: 'Build it again' }), { ok: true, name: 'packed agent 2' }, 'a replacement gets a name of its own');
  const refusedClose = JSON.stringify(await post(rebooted, rebootedLead, 'close', { child: 'packed agent' }));
  assert.ok(refusedClose.includes('"ok":false') && refusedClose.includes(packedFolder), refusedClose);
  assert.deepEqual(await post(rebooted, rebootedLead, 'close', { child: 'packed agent', discard: true }), { ok: true, closed: packedId });
  assert.ok(!fs.existsSync(packedFolder), 'discard removes its worktree');
  await stop();
  assert.ok(!recordText().includes(packedId), 'a closed session leaves no record');
});

test('a session its parent closed leaves no record, even with news the parent never read', async (testContext) => {
  const { boot, stop } = await restartableServer(testContext, installRestartableClaude);
  const recordFileOf = (childId: string): string => fs.readdirSync(recordFolder()).map((fileName) => path.join(recordFolder(), fileName)).find((filePath) => fs.readFileSync(filePath, 'utf8').includes(childId)) ?? assert.fail(`${childId} has no record`);

  const before = await boot();
  const { lead, spawnChild } = await workingLead(before);
  const closedId = await spawnChild('closed', 'Look around, then stop');
  const staleId = await spawnChild('stale', 'Look around, then stop');
  const keptId = await spawnChild('kept', 'Look around, then stop');
  const children = [closedId, staleId, keptId].map((childId) => sessionOf(before, childId));
  await waitFor(() => children.every((child) => child.isBetweenTurns()), 'the children finished their turns', AGENT_DEADLINE_MS);
  for (const child of children) assert.deepEqual(await post(before, child, 'send', { words: ['news nobody reads'] }), { ok: true });
  assert.deepEqual(await post(before, lead, 'close', { child: 'closed agent' }), { ok: true, closed: closedId });
  await waitFor(() => !recordText().includes(closedId), 'the close drops its record once it settles, unread news and all', AGENT_DEADLINE_MS);
  await stop();

  const closeRecordOf = (childId: string, isNewsWaking: boolean): void => {
    const filePath = recordFileOf(childId);
    const { child } = SpawnedChildFile.parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    const unread = child.toParent.unread.map((entry) => ({ ...entry, wakes: isNewsWaking }));
    const closedChild = { ...child, ending: { cause: 'parent-closed' as const, isSettled: true }, toParent: { ...child.toParent, unread } };
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, child: closedChild }));
  };
  closeRecordOf(staleId, false);
  closeRecordOf(keptId, true);
  const after = await boot();
  assert.equal(after.getSession(staleId), null, 'a closed session saved by an older server does not come back');
  await waitFor(() => !recordText().includes(staleId), 'its record is removed', AGENT_DEADLINE_MS);
  await stop();
  assert.ok(recordText().includes(keptId), 'news that still wakes the parent, such as a kept worktree, keeps the record');
});
