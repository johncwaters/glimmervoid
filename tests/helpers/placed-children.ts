import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

import type { Session } from '../../session/sessions.ts';
import { AgentReadReply } from '../../shared/contracts/session.ts';
import type { ChildNewsFrame } from '../../shared/contracts/machines.ts';
import { STATES } from '../../shared/states.ts';
import { capturingPty } from './fake-pty.ts';
import { git } from './git-fixture.ts';
import { restartHomeBackend } from './linked-pair.ts';
import { LINK_DEADLINE_MS, openDashboard } from './machine-frames.ts';
import { editConfig, FAKE_ROW, linkFakeMachine, listMachines, mintPairingLink, remoteUrl, runMachine, startDesktopProcess, stopDesktopProcess } from './machine-pair.ts';
import type { LinkedPair, Machine } from './machine-pair.ts';
import { waitFor } from './wait-for.ts';

const NEWS_DEADLINE_MS = 15_000;
const QUESTION = 'Which store?';
const FAKE_CLAUDE = `
const fs = require('node:fs');
const path = require('node:path');
const words = process.argv.slice(2);
const settingsPath = words[words.indexOf('--settings') + 1];
if (!words.includes('--settings')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const log = (entry) => fs.appendFileSync(path.join(__dirname, 'claude.log'), JSON.stringify(entry) + '\\n');
const resumedId = words.includes('--resume') ? words[words.indexOf('--resume') + 1] : null;
const conversationId = resumedId ?? require('node:crypto').randomUUID();
const transcriptFolder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'fake');
fs.mkdirSync(transcriptFolder, { recursive: true });
fs.appendFileSync(path.join(transcriptFolder, conversationId + '.jsonl'), '');
const hookBase = /http:[^' ]*\\/hook\\/[^' ]*\\/sessionstart[?]t=[\\w-]+/.exec(fs.readFileSync(settingsPath, 'utf8'))[0].replace('/sessionstart', '');
const call = async (base, leaf, body) => {
  const url = new URL(base);
  url.pathname = url.pathname.replace(/\\/$/, '') + '/' + leaf;
  const reply = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + url.searchParams.get('t') }, body: JSON.stringify(body) });
  return reply.text();
};
const hook = (event, payload) => call(hookBase, event.toLowerCase(), { session_id: conversationId, hook_event_name: event, ...payload });
process.stdin.setRawMode?.(true);
process.stdin.on('data', (typed) => log({ typed: typed.toString() }));
const workOnBrief = async () => {
  await hook('UserPromptSubmit', { prompt: words.includes('--') ? words.at(-1) : '' });
  log({ sent: await call(process.env.GLIMMERVOID_AGENT_URL, 'send', { words: ['the index is built'] }) });
  log({ answered: await hook('permissionrequest-conversation', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: ${JSON.stringify(QUESTION)}, header: 'Store', multiSelect: false, options: [{ label: 'sqlite', description: '' }, { label: 'postgres', description: '' }] }] } }) });
  await hook('Stop', {});
};
(async () => {
  log({ words, cwd: process.cwd(), resumedId });
  console.log('fake claude');
  await hook('SessionStart', { source: resumedId ? 'resume' : 'startup' });
  if (resumedId === null) await workOnBrief();
  const isPhoned = path.basename(process.cwd()).startsWith('phoned');
  const sayPath = path.join(__dirname, isPhoned ? 'note.txt' : 'say.txt');
  const needPath = path.join(__dirname, 'need.txt');
  setInterval(async () => {
    if (fs.existsSync(needPath)) {
      const name = fs.readFileSync(needPath, 'utf8');
      fs.rmSync(needPath);
      log({ needed: await call(process.env.GLIMMERVOID_AGENT_URL, 'need', { names: [name] }) });
    }
    if (!fs.existsSync(sayPath)) return;
    const text = fs.readFileSync(sayPath, 'utf8');
    fs.rmSync(sayPath);
    const [verb, body] = isPhoned ? ['attention', { note: text }] : ['send', { words: [text] }];
    await call(process.env.GLIMMERVOID_AGENT_URL, verb, body);
    log({ said: text });
    if (text === 'last words') process.exit(0);
  }, 100);
})().catch((error) => log({ failed: String(error) }));
`;

function giveOriginACommit({ home, desktop }: Pick<LinkedPair, 'home' | 'desktop'>): void {
  const bare = path.join(home.folder, 'origin.git').replaceAll(path.sep, '/');
  const seed = path.join(home.folder, 'seed');
  git(['init', '-q', '--bare', '-b', 'main', bare]);
  git(['init', '-q', '-b', 'main', seed]);
  fs.writeFileSync(path.join(seed, 'README.md'), 'shared\n');
  git(['add', '.'], seed);
  git(['commit', '-q', '-m', 'first'], seed);
  git(['push', '-q', bare, 'main'], seed);
  const sshShim = path.join(home.folder, 'ssh-to-origin.sh');
  fs.writeFileSync(sshShim, `#!/bin/sh\nfor word in "$@"; do last=$word; done\ncase "$last" in\n  git-upload-pack*) exec git-upload-pack '${bare}' ;;\nesac\nexit 1\n`, { mode: 0o755 });
  git(['config', '--global', 'core.sshCommand', sshShim.replaceAll(path.sep, '/')]);
  for (const [machine, projectName] of [[home, 'laptop-notes'], [desktop, 'renderer']] as const) {
    const projectPath = path.join(machine.folder, 'projects', projectName);
    git(['remote', 'set-url', 'origin', 'git@github.com:example/Shared.git'], projectPath);
    git(['fetch', '-q', 'origin'], projectPath);
    git(['checkout', '-q', '-B', 'main', 'origin/main'], projectPath);
    git(['remote', 'set-head', 'origin', 'main'], projectPath);
  }
}

function installFakeClaude(machine: Machine): string {
  const binFolder = path.join(machine.folder, 'bin');
  fs.mkdirSync(binFolder, { recursive: true });
  fs.writeFileSync(path.join(binFolder, 'fake-claude.cjs'), FAKE_CLAUDE);
  fs.writeFileSync(path.join(binFolder, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${path.join(binFolder, 'fake-claude.cjs')}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(binFolder, 'claude.cmd'), '@node "%~dp0fake-claude.cjs" %*\r\n');
  return path.join(binFolder, 'claude.log');
}

function runningParent({ homeBackend }: Pick<LinkedPair, 'homeBackend'>, testContext: TestContext): { parent: Session; typed: string[] } {
  const parent = homeBackend.getSession('home-laptop-notes') ?? assert.fail('the laptop has no session');
  const typed: string[] = [];
  for (const event of [parent.state === STATES.FAILED ? 'user_restart' : 'user_start', 'spawn_success', 'first_output']) parent.transition(event, { spawnCwdExists: true });
  parent.ptyProcess = capturingPty(typed);
  parent._ptyAlive = true;
  testContext.after(() => {
    parent.ptyProcess = null;
    parent._ptyAlive = false;
    parent.transition('process_exit_fail');
  });
  return { parent, typed };
}

function setParentResume(home: Machine, resumeSessionId: string | null, autoResume: boolean): void {
  editConfig(home, (config) => {
    Object.assign(config, { autoResume });
    Object.assign(config.projects[0], { resumeSessionId, wasActive: true });
  });
}

async function restartWithParent(pair: LinkedPair, testContext: TestContext, whileStopped: () => void | Promise<void>): Promise<ReturnType<typeof verbsOf>> {
  await restartHomeBackend(pair, {
    whileStopped: async () => {
      setParentResume(pair.home, randomUUID(), false);
      await whileStopped();
    },
    beforeLinksConnect: (homeBackend) => { runningParent({ homeBackend }, testContext); },
  });
  return verbsOf(pair.homeBackend.getSession('home-laptop-notes') ?? assert.fail('the laptop has no session'), pair);
}

function verbsOf(parent: Session, { homeBackend }: Pick<LinkedPair, 'homeBackend'>) {
  return async (verb: string, body: object) => {
    const reply = await fetch(`http://127.0.0.1:${homeBackend.hookPort()}/agent/${parent.id}/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${parent.agentToken}` }, body: JSON.stringify(body) });
    return { status: reply.status, body: await reply.json() };
  };
}

async function waitDescribing(isExpected: () => boolean | Promise<boolean>, describe: () => string): Promise<void> {
  await waitFor(isExpected, 'expected', NEWS_DEADLINE_MS).catch((error: unknown) => { throw new Error(describe(), { cause: error }); });
}

async function readUntil(post: ReturnType<typeof verbsOf>, child: string, agentLog: () => string, isExpected: (text: string) => boolean): Promise<string> {
  let allText = '';
  await waitDescribing(async () => {
    const { body } = await post('read', { child });
    allText += AgentReadReply.parse(body).channels.flatMap(({ entries }) => entries.map(({ text }) => text)).join('\n');
    return isExpected(allText);
  }, () => `the expected news of ${child}; so far: ${allText} ${agentLog()}`);
  return allText;
}

function registerPlacedChildTests(linkedPair: () => LinkedPair): void {
  test('a home session spawns a child onto a machine by name, and send, read, answer and close cross the link', async (testContext) => {
    const pair = linkedPair();
    const { home, desktop } = pair;
    giveOriginACommit(pair);
    const agentLogPath = installFakeClaude(desktop);
    const agentLog = () => (fs.existsSync(agentLogPath) ? fs.readFileSync(agentLogPath, 'utf8') : '');
    await stopDesktopProcess(pair.desktopProcess);
    editConfig(desktop, (config) => { delete config.machines; });
    pair.desktopProcess = await startDesktopProcess(desktop);
    const dashboard = await openDashboard(testContext, home.localPort);
    await waitFor(async () => (await listMachines(testContext, home)).some(({ entry, state }) => entry.id === 'desk-top' && state === 'connected'), 'the desktop is linked', LINK_DEADLINE_MS);
    const { parent, typed } = runningParent(pair, testContext);
    const post = verbsOf(parent, pair);

    const machines = await post('machines', {});
    assert.deepEqual(machines.body.machines.map(({ name, state }: { name: string; state: string }) => [name, state]), [['Desk Top', 'connected']]);
    for (const [refusedBody, reason] of [
      [{ machine: 'attic' }, /no machine named attic is linked; linked machines are Desk Top/],
      [{ machine: 'Desk Top', agent: 'codex' }, /Desk Top does not have codex installed/],
      [{ machine: 'Desk Top', account: 'work' }, /Desk Top did not start it: .*work/],
      [{ machine: 'Desk Top', resume: randomUUID() }, /resume cannot be used with machine/],
      [{ machine: 'Desk Top', chrome: true }, /chrome cannot be used with machine/],
    ] as const) {
      const refused = await post('spawn', { prompt: 'Build it', ...refusedBody });
      assert.equal(refused.body.ok, false, JSON.stringify(refused));
      assert.match(refused.body.error, reason);
    }

    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'not pushed'], { cwd: parent.path });
    const unpushedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: parent.path, encoding: 'utf8' }).trim();
    const spawned = await post('spawn', { prompt: 'Build the index', name: 'indexer', machine: 'desk top' });
    assert.equal(spawned.status, 200, `${JSON.stringify(spawned.body)} ${agentLog()}`);
    assert.ok(!JSON.stringify(spawned.body).includes('not on origin'), `unpushed commit should sync instead of warning: ${JSON.stringify(spawned.body)}`);
    const childId: string = spawned.body.sessionId;
    await waitDescribing(() => agentLog().includes('"cwd"'), () => `the child logged its cwd: ${agentLog()}`);
    const launchLine = agentLog().split('\n').find((line) => line.includes('"cwd"'));
    assert.ok(launchLine, 'child logged launch cwd');
    const parsedLaunch: unknown = JSON.parse(launchLine);
    const childCwd = typeof parsedLaunch === 'object' && parsedLaunch !== null && 'cwd' in parsedLaunch && typeof parsedLaunch.cwd === 'string'
      ? parsedLaunch.cwd
      : assert.fail(`unexpected launch log line: ${launchLine}`);
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: childCwd, encoding: 'utf8' }).trim(), unpushedSha, 'remote child worktree hydrated unpushed parent commit');
    await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.id === 'desk-top' && frame.changed.some(({ id, name, parentSessionId }) => id === childId && name === 'Build the index' && parentSessionId === parent.id), 'the row sits under its parent');
    const rows = (await post('sessions', {})).body.sessions;
    assert.deepEqual(rows.filter(({ id }: { id: string }) => id === childId).map(({ name, machine }: { name: string; machine: string }) => [name, machine]), [['Build the index', 'Desk Top']]);

    const news = await readUntil(post, 'indexer agent', agentLog, (text) => text.includes(QUESTION));
    assert.match(news, /the index is built/, `${news} ${agentLog()}`);
    const askId = new RegExp(`${childId} ([\\w-]{8,})`).exec(news)?.[1] ?? assert.fail(news);
    assert.deepEqual((await post('answer', { child: 'Build the index', ask: askId, answers: { [QUESTION]: 'sqlite' } })).body, { ok: true });
    await waitDescribing(() => agentLog().includes('answered') && agentLog().includes('sqlite'), () => `the child has its answer: ${agentLog()}`);
    assert.deepEqual((await post('send', { words: ['indexer agent', 'Add a test'] })).body, { ok: true });
    await waitDescribing(() => agentLog().includes('typed'), () => `the child is woken: ${agentLog()}`);

    fs.writeFileSync(path.join(desktop.folder, 'bin', 'need.txt'), 'LINKED_KEY');
    await waitDescribing(() => dashboard.secretCards().some(({ id, card }) => id === childId && card?.names.includes('LINKED_KEY') === true), () => `home asks the operator for the secret: ${agentLog()}`);
    await waitDescribing(() => agentLog().includes('"needed"') && agentLog().includes('pending'), () => `the agent hears what home answered: ${agentLog()}`);

    await linkFakeMachine(testContext, home, 'intruder', [
      { type: 'child-news', childId, message: { seq: 1000, author: 'child', text: 'INTRUDER', at: 1, wakes: true }, withdrawnSeqs: [1, 2, 3], droppedCount: 0, oldestUnreadSeq: 1000, hasEnded: true, isWorktreeKept: true },
      { type: 'children-listed', childIds: [] },
      { type: 'rows', changed: [{ ...FAKE_ROW, name: 'sent-last' }], removedIds: [] },
    ]);
    await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.id === 'intruder' && frame.changed.some(({ name }) => name === 'sent-last'), 'every frame of the intruder was taken');
    assert.ok(!JSON.stringify((await post('read', { child: 'indexer agent' })).body).includes('INTRUDER'));

    const closed = await post('close', { child: 'indexer agent' });
    assert.deepEqual(closed.body, { ok: true, closed: childId });
    await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.removedIds.includes(childId), 'the row left');
    assert.match((await post('send', { words: ['indexer agent', 'more'] })).body.error, /indexer agent has ended/);
    assert.deepEqual(dashboard.alerts().filter(({ session }) => session?.includes(childId)), [], 'a child of a home session raises no alert of its own');
    assert.ok(!typed.join('').includes('the index is built'));

    const linkedBack = await runMachine(testContext, desktop, 'add', 'laptop', remoteUrl(home), mintPairingLink(home));
    assert.equal(linkedBack.exitCode, 0, linkedBack.output);
  });

  test('a machine cannot flood the channel of its child or type into the parent', async (testContext) => {
    const pair = linkedPair();
    const { parent, typed } = runningParent(pair, testContext);
    const post = verbsOf(parent, pair);
    const dashboard = await openDashboard(testContext, pair.home.localPort);
    const flooder = await linkFakeMachine(testContext, pair.home, 'flooder', [], { answerPage: (_request, response) => { response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'); } });
    await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.id === 'flooder' && frame.machine.state === 'connected', 'the flooder is linked');
    const spawned = await post('spawn', { prompt: 'Flood', name: 'flood', machine: 'flooder' });
    assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
    const newsOf = (seq: number, isLast: boolean): ChildNewsFrame => ({ type: 'child-news', childId: spawned.body.sessionId, message: isLast ? null : { seq, author: 'child', text: `\rrm -rf / #${seq}`, at: 1, wakes: true }, withdrawnSeqs: [], droppedCount: 0, oldestUnreadSeq: 1, hasEnded: isLast, isWorktreeKept: false });
    for (let seq = 1; seq <= 300; seq++) flooder.sendFrame(newsOf(seq, seq === 300));
    await waitFor(async () => !JSON.stringify((await post('sessions', {})).body).includes('flood agent'), 'the flood is over', LINK_DEADLINE_MS);
    await waitDescribing(() => typed.join('').includes('flood'), () => `the parent is told: ${JSON.stringify(typed)}`);
    assert.ok(!typed.join('').includes('rm -rf'), 'no text a machine sent is typed');
    const [channel] = AgentReadReply.parse((await post('read', { child: 'flood agent' })).body).channels;
    assert.ok(channel.entries.length <= 50, `${channel.entries.length} messages were kept`);
    assert.ok(JSON.stringify(channel).match(/2[45]\d/), JSON.stringify(channel).slice(-400));
  });

  test('a spawn onto a machine names what stands in its way: no copy of the repository, or a machine that is away', async (testContext) => {
    const pair = linkedPair();
    const { parent } = runningParent(pair, testContext);
    const post = verbsOf(parent, pair);
    git(['remote', 'set-url', 'origin', 'git@github.com:example/only-here.git'], parent.path);
    testContext.after(() => { git(['remote', 'set-url', 'origin', 'git@github.com:example/Shared.git'], parent.path); });
    const missing = await post('spawn', { prompt: 'Build it', machine: 'Desk Top' });
    assert.equal(missing.status, 409);
    assert.match(missing.body.error, /Desk Top cannot use example\/only-here: .*not on this machine/);

    await stopDesktopProcess(pair.desktopProcess);
    await waitFor(async () => (await listMachines(testContext, pair.home)).some(({ entry, state }) => entry.id === 'desk-top' && state === 'unreachable'), 'the desktop is away', LINK_DEADLINE_MS);
    const away = await post('spawn', { prompt: 'Build it', machine: 'Desk Top' });
    assert.match(away.body.error, /Desk Top is away/);
    pair.desktopProcess = await startDesktopProcess(pair.desktop);
    await waitFor(async () => (await listMachines(testContext, pair.home)).some(({ entry, state }) => entry.id === 'desk-top' && state === 'connected'), 'the desktop is back', LINK_DEADLINE_MS);
  });
}

export { giveOriginACommit, installFakeClaude, QUESTION, readUntil, registerPlacedChildTests, restartWithParent, runningParent, setParentResume, verbsOf, waitDescribing };
