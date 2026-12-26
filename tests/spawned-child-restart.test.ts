import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createBackend } from '../server/backend/backend.ts';
import { glimmervoidStatePath } from '../server/glimmervoid-state.ts';
import { registerBootPackAgents } from '../server/packs/register-boot-pack-agents.ts';
import { setCustomAgents } from '../session/adapters/index.ts';
import type { Session } from '../session/sessions.ts';
import { AgentReadReply } from '../shared/contracts/session.ts';
import { STATES } from '../shared/states.ts';
import { installApprovedAgentPack } from './helpers/approved-agent-pack.ts';
import { closeSocket, dashboardClient, openRecordingSocket } from './helpers/dashboard-ws.ts';
import { git } from './helpers/git-fixture.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { agentIngressBase, settleBackendShutdown } from './helpers/lanes.ts';
import type { Backend } from './helpers/lanes.ts';
import { installRestartableClaude } from './helpers/restartable-claude.ts';
import { isolateTranscriptHomes } from './helpers/transcript-homes.ts';
import { waitFor } from './helpers/wait-for.ts';

const AGENT_DEADLINE_MS = 8_000;
const PACK_AGENT_ID = 'packed-agent';

const sessionOf = (backend: Backend, id: string): Session => backend.getSession(id) ?? assert.fail(`${id} is not on the server`);
const post = async (backend: Backend, session: Session, verb: string, body: object) => {
  const reply = await fetch(`${await agentIngressBase(backend)}/agent/${session.id}/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.agentToken}` }, body: JSON.stringify(body) });
  return reply.json();
};
const readAll = async (backend: Backend, session: Session): Promise<string[]> => AgentReadReply.parse(await post(backend, session, 'read', {})).channels.flatMap(({ entries }) => entries.map(({ text }) => text));

const recordFolder = () => glimmervoidStatePath('spawned-children');
const recordText = () => (fs.existsSync(recordFolder()) ? fs.readdirSync(recordFolder()).map((fileName) => fs.readFileSync(path.join(recordFolder(), fileName), 'utf8')).join('\n') : '');

async function restartableServer(testContext: TestContext) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-child-restart-')));
  const projectPath = path.join(folder, 'project');
  fs.mkdirSync(projectPath);
  git(['init', '-q', '-b', 'main'], projectPath);
  git(['commit', '-q', '--allow-empty', '-m', 'first'], projectPath);
  const configPath = path.join(folder, 'config.json');
  const editConfig = (edit: (config: Record<string, unknown>) => void) => {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    edit(config);
    fs.writeFileSync(configPath, JSON.stringify(config));
  };
  fs.writeFileSync(configPath, JSON.stringify({ checkForUpdates: false, sessionMemoryReserveMB: 0, projects: [{ id: 'lead', name: 'lead', path: projectPath }], repoRoots: [] }));
  const previousEnvironment = { GLIMMERVOID_CONFIG: process.env.GLIMMERVOID_CONFIG, PATH: process.env.PATH };
  const restoreTranscriptHomes = isolateTranscriptHomes(folder);
  const { launches, typed } = installRestartableClaude(path.join(folder, 'bin'));
  const removeAgentPack = await installApprovedAgentPack('packed', { id: PACK_AGENT_ID, label: 'Packed', command: 'node', args: ['-e', 'setInterval(() => {}, 1000)'] });
  process.env.GLIMMERVOID_CONFIG = configPath;
  process.env.PATH = [path.join(folder, 'bin'), process.env.PATH].join(path.delimiter);

  let livePort = 0;
  let live: { backend: Backend; server: http.Server } | null = null;
  const stop = async () => {
    if (live === null) return;
    const { backend, server } = live;
    live = null;
    await settleBackendShutdown(backend);
    server.closeAllConnections();
    await closeServer(server);
  };
  const boot = async (): Promise<Backend> => {
    setCustomAgents([]);
    await registerBootPackAgents();
    const server = http.createServer();
    const backend = createBackend(server, { staticDir: null });
    server.on('request', backend.app);
    live = { backend, server };
    livePort = await listenOnLoopback(server);
    return backend;
  };
  testContext.after(async () => {
    await stop();
    removeAgentPack();
    setCustomAgents([]);
    restoreTranscriptHomes();
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      if (value !== undefined) process.env[name] = value;
    }
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  });

  return { folder, editConfig, launches, typed, removeAgentPack, boot, stop, port: () => livePort };
}

async function workingLead(backend: Backend) {
  const lead = sessionOf(backend, 'lead');
  await lead.start();
  await waitFor(() => lead.state === STATES.RUNNING, 'the lead is mid-turn', AGENT_DEADLINE_MS);
  const spawnChild = async (name: string, prompt: string, agent?: string): Promise<string> => {
    const spawned = await post(backend, lead, 'spawn', { name, prompt, agent });
    assert.equal(spawned.ok, true, JSON.stringify(spawned));
    return spawned.sessionId;
  };
  return { lead, spawnChild };
}

test('spawned sessions come back after a server restart with their parent, worktree, conversation and unread messages', async (testContext) => {
  const { folder, editConfig, launches, boot, stop, port } = await restartableServer(testContext);
  const launchOf = (conversationId: string | null, isResumed: boolean) => launches().findIndex((launch) => launch.conversationId === conversationId && launch.isResumed === isResumed);

  const before = await boot();
  const { lead, spawnChild } = await workingLead(before);
  const idlerId = await spawnChild('idler', 'Look around, then stop');
  const workerId = await spawnChild('worker', 'Build the index');
  const unsavedId = await spawnChild('unsaved', 'Build with no transcript');
  await spawnChild('ender', 'Report, then quit');
  const packedId = await spawnChild('packed', 'Build with a pack', PACK_AGENT_ID);
  const worker = sessionOf(before, workerId);
  const idler = sessionOf(before, idlerId);
  await waitFor(() => worker.state === STATES.RUNNING && idler.isBetweenTurns() && idler.resumeSessionId !== null && sessionOf(before, unsavedId).state === STATES.RUNNING, 'the children took their prompts', AGENT_DEADLINE_MS);
  await waitFor(() => before.getSession(workerId) !== null && launches().some(({ prompt }) => prompt.startsWith('Report')), 'the ender ran', AGENT_DEADLINE_MS);
  const { conversationId: workerConversationId, cwd: workerFolder } = launches().find(({ prompt }) => prompt === 'Build the index') ?? assert.fail('the worker never launched');
  git(['switch', '-q', '-c', 'fix/index'], workerFolder);
  fs.writeFileSync(path.join(workerFolder, 'half-done.txt'), 'half');
  await post(before, worker, 'send', { words: ['halfway there'] });
  assert.equal((await post(before, lead, 'send', { words: ['worker agent', 'also write docs'] })).ok, true);
  await waitFor(() => recordText().includes('"isSettled": true'), 'the end of the ender is recorded', AGENT_DEADLINE_MS);
  const idlerConversationId = idler.resumeSessionId;
  await stop();

  const after = await boot();
  const returnedWorker = sessionOf(after, workerId);
  const returnedLead = sessionOf(after, 'lead');
  assert.deepEqual([returnedWorker.name, returnedWorker.parent?.sessionId, returnedWorker.worktreeDir], ['worker agent', 'lead', workerFolder]);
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

test('after a restart a message starts a stopped session from its brief, and a missing agent is reported once and keeps its session until it is closed', async (testContext) => {
  const { folder, editConfig, launches, typed, removeAgentPack, boot, stop } = await restartableServer(testContext);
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
