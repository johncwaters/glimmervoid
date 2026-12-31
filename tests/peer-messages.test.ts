import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { Session } from '../session/sessions.ts';
import type { SessionOptions } from '../session/sessions.ts';
import { AgentBoardRow, AgentReadReply } from '../shared/contracts/session.ts';
import { SYSTEM_DELIVERY_EVENT } from '../shared/contracts/trace.ts';
import { PEER_MESSAGE_LINE } from '../shared/glimmervoid-lines.ts';
import { STATES } from '../shared/states.ts';
import { routeToolCall, GROUPED_TOOLS } from '../mcp/core/tools.ts';
import { DEFAULT_TIMER_FNS, type SetTimeoutFn } from '../shared/timer-deps.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { waitFor } from './helpers/wait-for.ts';

interface TimerDeps {
  setTimeoutFn: SetTimeoutFn;
}

const WAKE_DEADLINE_MS = 10_000;

function sessionIn(repo: string, id: string, options: Partial<SessionOptions> = {}): Session {
  const repoPath = path.join(os.tmpdir(), repo);
  fs.mkdirSync(repoPath, { recursive: true });
  return new Session({ id, name: `${id} work`, path: repoPath, ptySpawn: () => fakePty(), spawnCommand: { path: process.execPath, kind: 'exe' }, ...options });
}

function wiringOver(sessions: readonly Session[], peerInboxFolder: string | null = null, configFilename = 'config.json', timers: Partial<TimerDeps> = {}) {
  const agentSessions = new Map<string, Session>();
  const wiring = createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, projects: [] },
    agentSessions,
    listAllSessions: () => [...sessions],
    listBoardSessions: () => [...sessions],
    makeSession: () => assert.fail('nothing is spawned here'),
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate: { run: (task: () => unknown) => Promise.resolve(task()) },
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    peerInboxFiles: peerInboxFolder === null ? null : { folderPath: peerInboxFolder, configPath: path.join(peerInboxFolder, configFilename) },
    logger: { warn: () => {} },
    ...timers,
  });
  for (const session of sessions) wiring.watchSessionWakes(session);
  return wiring;
}

async function startIdle(session: Session): Promise<string[]> {
  const written: string[] = [];
  session.write = (text) => { written.push(text); };
  await session.start();
  session.transition('first_output');
  assert.equal(session.state, STATES.IDLE);
  return written;
}

function makeBusy(session: Session): void {
  session.ingestHookSignal({ event: 'UserPromptSubmit', signal: 'resume', source: 'hook', ts: 1, payload: { prompt: 'keep working' } });
  session.transition('new_output');
  assert.equal(session.state, STATES.RUNNING);
}

async function readBy(wiring: ReturnType<typeof wiringOver>, session: Session, request: Record<string, unknown> = {}) {
  const reply = await wiring.handle(session, 'read', request);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return AgentReadReply.parse(reply.body).channels;
}

const textsOf = (channels: AgentReadReply['channels']) => channels.flatMap(({ entries }) => entries.map(({ from, text }) => [from, text]));
const pastedLines = (written: readonly string[]) => written.filter((text) => text.includes(PEER_MESSAGE_LINE)).length;

test('an agent messages an unrelated session in another repo by name, wakes it once, and gets an answer back by id', async () => {
  const api = sessionIn('api-repo', 'api');
  const site = sessionIn('site-repo', 'site');
  try {
    const wiring = wiringOver([api, site]);
    const typedAtApi = await startIdle(api);
    const typedAtSite = await startIdle(site);
    makeBusy(api);
    let systemDeliveries = 0;
    site.on(SYSTEM_DELIVERY_EVENT, () => { systemDeliveries += 1; });

    assert.deepEqual((await wiring.handle(api, 'send', { to: 'site work', words: ['the', 'login route moved'] })).body, { ok: true });
    await waitFor(() => systemDeliveries === 1, 'the idle recipient is woken', WAKE_DEADLINE_MS);
    assert.equal(pastedLines(typedAtSite), 1);
    assert.equal(typedAtSite.some((text) => text.includes('login route')), false, 'the terminal never gets the message body');

    makeBusy(site);
    assert.deepEqual(textsOf(await readBy(wiring, site)), [['peer', `${api.name} (api): the login route moved`]]);
    assert.deepEqual(await readBy(wiring, site), [], 'a read message is gone');

    assert.equal((await wiring.handle(site, 'send', { to: 'api', words: ['thanks, updating'] })).status, 200);
    assert.equal(pastedLines(typedAtApi), 0, 'nothing is typed into a working session');
    assert.equal(wiring.takeInTurnNotice('api', { path: 'hook', via: 'PostToolUse' }), PEER_MESSAGE_LINE);
    assert.equal(wiring.takeInTurnNotice('api', { path: 'hook', via: 'PostToolUse' }), null);
    assert.deepEqual(textsOf(await readBy(wiring, api)), [['peer', `${site.name} (site): thanks, updating`]]);
  } finally {
    api.destroy();
    site.destroy();
  }
});

test('a message to an idle session waits while the operator has an unsent draft there', async () => {
  const sender = sessionIn('api-repo', 'sender');
  const recipient = sessionIn('site-repo', 'recipient');
  try {
    const heldForMs: number[] = [];
    const wiring = wiringOver([sender, recipient], null, 'config.json', {
      setTimeoutFn: (callback, delayMs) => {
        heldForMs.push(delayMs);
        return DEFAULT_TIMER_FNS.setTimeoutFn(callback, delayMs);
      },
    });
    await startIdle(sender);
    const typed = await startIdle(recipient);
    recipient.noteOperatorInput('half a thought');
    assert.equal((await wiring.handle(sender, 'send', { to: 'recipient', words: ['hello'] })).status, 200);
    recipient.emit('state-change', { from: STATES.RUNNING, to: STATES.IDLE });
    await waitFor(() => heldForMs.length > 0, 'the wake is held for later', WAKE_DEADLINE_MS);
    assert.equal(pastedLines(typed), 0);
    assert.equal(textsOf(await readBy(wiring, recipient)).length, 1);
  } finally {
    sender.destroy();
    recipient.destroy();
  }
});

test('a shell, a lane, a stopped session, the sender itself, an unknown name and a shared name are refused with nothing kept', async () => {
  const sender = sessionIn('api-repo', 'sender');
  const shell = sessionIn('home', 'shell', { agent: 'shell' });
  const lane = sessionIn('lane', 'lane', { ephemeral: true });
  const stopped = sessionIn('old', 'stopped');
  const twins = [sessionIn('a', 'twin-a', { name: 'twin' }), sessionIn('b', 'twin-b', { name: 'twin' })];
  const all = [sender, shell, lane, stopped, ...twins];
  try {
    const wiring = wiringOver(all);
    for (const session of [sender, shell, lane]) await session.start();
    const refusals: [string, number, RegExp][] = [
      ['shell', 409, /is a shell/], ['lane', 409, /is a lane/], ['stopped', 409, /not running/],
      ['sender', 409, /cannot message itself/], ['nobody', 404, /no live session/], ['twin', 404, /more than one session/],
    ];
    for (const [to, status, why] of refusals) {
      const reply = await wiring.handle(sender, 'send', { to, words: ['hi'] });
      assert.equal(reply.status, status, to);
      assert.match(JSON.stringify(reply.body), why);
    }
    assert.equal((await wiring.handle(lane, 'send', { to: 'sender', words: ['hi'] })).status, 403, 'a lane cannot send');
    for (const session of all) assert.equal(wiring.takeInTurnNotice(session.id, { path: 'hook', via: 'PostToolUse' }), null);
  } finally {
    for (const session of all) session.destroy();
  }
});

test('one sender is stopped after six messages in ten minutes, over all recipients', async () => {
  const sender = sessionIn('api-repo', 'sender');
  const recipients = [sessionIn('b', 'first'), sessionIn('c', 'second')];
  try {
    const wiring = wiringOver([sender, ...recipients]);
    for (const session of [sender, ...recipients]) await session.start();
    assert.equal((await wiring.handle(sender, 'send', { to: 'first', words: ['same'] })).status, 200);
    assert.equal((await wiring.handle(sender, 'send', { to: 'first', words: ['same'] })).status, 429);
    for (let sent = 1; sent < 6; sent += 1) assert.equal((await wiring.handle(sender, 'send', { to: 'second', words: [`note ${sent}`] })).status, 200);
    assert.equal((await wiring.handle(sender, 'send', { to: 'first', words: ['one more'] })).status, 429);
  } finally {
    for (const session of [sender, ...recipients]) session.destroy();
  }
});

test('an unread message survives a restart, wakes the session that comes back, pages by cursor, and goes with a removed session', async () => {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gv-peer-messages-'));
  const sender = sessionIn('api-repo', 'sender');
  const before = sessionIn('site-repo', 'recipient');
  const after = sessionIn('site-repo', 'recipient');
  try {
    const firstRun = wiringOver([sender, before], folder);
    await sender.start();
    await before.start();
    const longText = `${'a'.repeat(9000)}end`;
    assert.equal((await firstRun.handle(sender, 'send', { to: 'recipient', words: [longText] })).status, 200);
    before.destroy('server_stopped');

    const secondRun = wiringOver([sender, after], folder);
    const typed = await startIdle(after);
    await waitFor(() => pastedLines(typed) === 1, 'the restarted session is woken', WAKE_DEADLINE_MS);
    const [firstPage] = await readBy(secondRun, after);
    assert.ok(firstPage?.nextCursor);
    assert.equal((await secondRun.handle(sender, 'read', { cursor: firstPage.nextCursor })).status, 404, 'no other session reads it');
    const [lastPage] = await readBy(secondRun, after, { cursor: firstPage.nextCursor });
    assert.equal(`${firstPage.entries[0]?.text}${lastPage?.entries[0]?.text}`, `${sender.name} (sender): ${longText}`);
    await waitFor(() => fs.readdirSync(folder).length === 0, 'a read inbox leaves no file', WAKE_DEADLINE_MS);

    assert.equal((await secondRun.handle(sender, 'send', { to: 'recipient', words: ['again'] })).status, 200);
    assert.equal(fs.readdirSync(folder).length, 1);
    after.destroy('removed');
    await waitFor(() => fs.readdirSync(folder).length === 0, 'a removed session leaves no file', WAKE_DEADLINE_MS);
  } finally {
    for (const session of [sender, before, after]) session.destroy();
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
});

test('saved messages that cannot be read once are kept, refused a new one, and delivered when the file reads again', async (t) => {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gv-peer-messages-'));
  const sender = sessionIn('api-repo', 'sender');
  const before = sessionIn('site-repo', 'recipient');
  const after = sessionIn('site-repo', 'recipient');
  try {
    const firstRun = wiringOver([sender, before], folder);
    await sender.start();
    await before.start();
    assert.equal((await firstRun.handle(sender, 'send', { to: 'recipient', words: ['one'] })).status, 200);
    before.destroy('server_stopped');

    const readFile = fs.promises.readFile;
    let isDiskBusy = true;
    t.mock.method(fs.promises, 'readFile', (...readArguments: Parameters<typeof readFile>) => {
      if (isDiskBusy && typeof readArguments[0] === 'string' && readArguments[0].endsWith('recipient.json')) return Promise.reject(Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
      return readFile(...readArguments);
    });
    const secondRun = wiringOver([sender, after], folder);
    await startIdle(after);
    const refused = await secondRun.handle(sender, 'send', { to: 'recipient', words: ['two'] });
    assert.equal(refused.status, 503);
    assert.match(JSON.stringify(refused.body), /nothing was sent/);
    isDiskBusy = false;
    assert.equal((await secondRun.handle(sender, 'send', { to: 'recipient', words: ['two'] })).status, 200, 'a refused message can be sent again at once');
    assert.deepEqual(textsOf(await readBy(secondRun, after)).map(([, text]) => text.split(': ')[1]), ['one', 'two']);
  } finally {
    for (const session of [sender, before, after]) session.destroy();
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
});

test('the sessions list names the repos each session works in, a workspace by its own repos, and never a path', async () => {
  const api = sessionIn('api-repo', 'api');
  const workspace = sessionIn('ws-login-1a2b3c4d', 'login', { workspaceRepos: [path.join(os.tmpdir(), 'api-repo'), path.join(os.tmpdir(), 'site-repo')] });
  try {
    const listed = await wiringOver([api, workspace]).handle(api, 'sessions', {});
    assert.ok(listed.body.ok && 'sessions' in listed.body);
    assert.deepEqual(AgentBoardRow.array().parse(listed.body.sessions).map(({ id, repo }) => [id, repo]), [['api', 'api-repo'], ['login', 'api-repo, site-repo']]);
    assert.equal(JSON.stringify(listed.body).includes(os.tmpdir()), false);
  } finally {
    api.destroy();
    workspace.destroy();
  }
});

test('two configs on one home keep separate inboxes for a session id they share', async () => {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gv-peer-messages-'));
  const sender = sessionIn('api-repo', 'sender');
  const installed = sessionIn('site-repo', 'shared');
  const development = sessionIn('site-repo', 'shared');
  const developmentSender = sessionIn('api-repo', 'dev-sender');
  const savedFiles = () => fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map(({ name }) => name);
  try {
    const installedRun = wiringOver([sender, installed], folder);
    await sender.start();
    await installed.start();
    assert.equal((await installedRun.handle(sender, 'send', { to: 'shared', words: ['for the installed one'] })).status, 200);
    const developmentRun = wiringOver([development, developmentSender], folder, 'dev.json');
    await developmentSender.start();
    await development.start();
    assert.equal((await developmentRun.handle(developmentSender, 'send', { to: 'shared', words: ['for the development one'] })).status, 200);
    assert.equal(savedFiles().length, 2);
    assert.deepEqual(textsOf(await readBy(developmentRun, development)).map(([, text]) => text.split(': ')[1]), ['for the development one']);
    development.destroy('removed');
    await waitFor(() => savedFiles().length < 2, 'the removed session leaves no file', WAKE_DEADLINE_MS);
    assert.deepEqual(savedFiles(), ['shared.json']);
  } finally {
    for (const session of [sender, installed, development, developmentSender]) session.destroy();
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
});

test('the session tool sends to any session without a child, and refuses child and to together', () => {
  const tool = GROUPED_TOOLS.find(({ name }) => name === 'session') ?? assert.fail('no session tool');
  for (const ownsSpawnedSessions of [true, false]) {
    const context = { ownsSpawnedSessions, resolveSessionPath: (requestedPath: string) => requestedPath };
    const routed = routeToolCall(tool, { action: 'send', to: 'site', text: 'hello' }, context);
    assert.deepEqual(routed.ok && routed.payload, { words: ['hello'], to: 'site' });
  }
  const both = routeToolCall(tool, { action: 'send', to: 'site', child: 'c1', text: 'hello' }, { ownsSpawnedSessions: true, resolveSessionPath: (requestedPath) => requestedPath });
  assert.ok(!both.ok && /child or to, not both/.test(both.error));
});
