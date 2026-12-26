import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { z } from 'zod';

import { PlacedChildId } from '../../shared/contracts/machines.ts';
import { AgentReadReply } from '../../shared/contracts/session.ts';
import { SpawnedChildFile } from '../../shared/contracts/spawned-children.ts';
import { LINK_DEADLINE_MS } from './machine-frames.ts';
import { editConfig, endTerminalKeeper, listMachines, mintPairingLink, pairingsOf, remoteUrl, runMachine, startDesktopProcess, stopDesktopProcess } from './machine-pair.ts';
import type { LinkedPair } from './machine-pair.ts';
import { installFakeClaude, QUESTION, readUntil, restartWithParent, runningParent, verbsOf, waitDescribing } from './placed-children.ts';
import { waitFor } from './wait-for.ts';

const FULL_MAILBOX_LENGTH = 50;
const SpawnReply = z.object({ sessionId: PlacedChildId });
const AgentLaunch = z.object({ cwd: z.string() });

type Post = ReturnType<typeof verbsOf>;

function agentOn({ desktop }: LinkedPair) {
  const agentLogPath = installFakeClaude(desktop);
  const agentLog = () => (fs.existsSync(agentLogPath) ? fs.readFileSync(agentLogPath, 'utf8') : '');
  return {
    agentLog,
    countOf: (logged: string) => agentLog().split(logged).length - 1,
    resumedCountOf: (conversationId: string) => agentLog().split(`"resumedId":"${conversationId}"`).length - 1,
    say: async (text: string) => {
      const draftPath = path.join(desktop.folder, 'bin', 'say.draft');
      fs.writeFileSync(draftPath, text);
      fs.renameSync(draftPath, path.join(desktop.folder, 'bin', 'say.txt'));
      await waitDescribing(() => agentLog().includes(JSON.stringify({ said: text })), () => `the child said ${text}: ${agentLog()}`);
    },
  };
}

function recordsOn({ desktop }: LinkedPair) {
  const folderPath = path.join(desktop.folder, 'spawned-children');
  const pathOf = (childId: string): string | null => fs.readdirSync(folderPath, { recursive: true, encoding: 'utf8' }).filter((name) => name.includes(childId)).map((name) => path.join(folderPath, name)).at(0) ?? null;
  const read = (childId: string): SpawnedChildFile => SpawnedChildFile.parse(JSON.parse(fs.readFileSync(pathOf(childId) ?? assert.fail(`${childId} has no record`), 'utf8')));
  return {
    pathOf, read,
    childOf: (childId: string) => (pathOf(childId) === null ? null : read(childId).child),
    write: (childId: string, file: SpawnedChildFile) => fs.writeFileSync(pathOf(childId) ?? assert.fail(`${childId} has no record`), JSON.stringify(file)),
  };
}

function linkedDesktop(testContext: TestContext, pair: LinkedPair) {
  const agent = agentOn(pair);
  const records = recordsOn(pair);
  const conversationIdOf = (childId: string): string => records.childOf(childId)?.project.resumeSessionId ?? assert.fail(`${childId} has no conversation`);
  const desktopView = async () => (await listMachines(testContext, pair.home)).find(({ entry }) => entry.id === 'desk-top');
  const spawnAsking = async (post: Post, name: string) => {
    const spawned = await post('spawn', { prompt: 'Build the index', name, machine: 'desk top' });
    assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
    const childId = SpawnReply.parse(spawned.body).sessionId;
    const askId = new RegExp(`${childId} ([\\w-]{8,})`).exec(await readUntil(post, `${name} agent`, agent.agentLog, (text) => text.includes(QUESTION)))?.[1];
    return { childId, askId };
  };
  return {
    ...agent, records, conversationIdOf, desktopView, spawnAsking,
    spawnIdle: async (post: Post, name: string) => {
      const { childId, askId } = await spawnAsking(post, name);
      assert.deepEqual((await post('answer', { child: `${name} agent`, ask: askId, answers: { [QUESTION]: 'sqlite' } })).body, { ok: true });
      await waitFor(() => records.childOf(childId)?.project.wasWorking === false && Boolean(records.childOf(childId)?.project.resumeSessionId), `${name} is idle and recorded`, LINK_DEADLINE_MS);
      return { childId, conversationId: conversationIdOf(childId) };
    },
    restart: async (stopSignal: 'SIGKILL' | 'SIGTERM', whileStopped: () => void = () => {}, { isPowerCut = true } = {}) => {
      await stopDesktopProcess(pair.desktopProcess, stopSignal);
      if (stopSignal === 'SIGKILL' && isPowerCut) await endTerminalKeeper(pair.desktop);
      whileStopped();
      pair.desktopProcess = await startDesktopProcess(pair.desktop);
    },
    waitUntilLinked: () => waitFor(async () => (await desktopView())?.state === 'connected', 'the desktop is linked', LINK_DEADLINE_MS),
    waitUntilListed: (childId: string, isListed: boolean) => waitFor(async () => {
      const view = await desktopView();
      return view?.state === 'connected' && view.sessions.some(({ id }) => id === childId) === isListed;
    }, `${childId} is ${isListed ? 'back' : 'gone'}`, LINK_DEADLINE_MS),
  };
}

function withFullMailbox({ version, child }: SpawnedChildFile): SpawnedChildFile {
  const [entry] = child.toParent.unread;
  return { version, child: { ...child, toParent: { ...child.toParent, unread: Array.from({ length: FULL_MAILBOX_LENGTH }, () => entry) } } };
}

function registerMachineRestartTests(linkedPair: () => LinkedPair): void {
  test('a child on a machine runs on through a crash, and outlives two power cuts that lose its last report, and neither repeats, drops nor hides a message', async (testContext) => {
    const pair = linkedPair();
    const { agentLog, countOf, records, restart, resumedCountOf, say, spawnIdle, waitUntilLinked, waitUntilListed } = linkedDesktop(testContext, pair);
    const post = verbsOf(runningParent(pair, testContext).parent, pair);
    const { childId, conversationId } = await spawnIdle(post, 'steady');
    await restart('SIGKILL', () => {}, { isPowerCut: false });
    await waitUntilListed(childId, true);
    await say('said after a crash');
    await readUntil(post, 'steady agent', agentLog, (text) => text.includes('said after a crash'));
    assert.equal(resumedCountOf(conversationId), 0, 'a crash leaves its agent running');
    const recordBeforeLastReport = withFullMailbox(records.read(childId));
    await say('heard but never saved');
    await readUntil(post, 'steady agent', agentLog, (text) => text.includes('heard but never saved'));
    for (const [resumedCount, report] of [[1, 'said after one power cut'], [2, 'said after two power cuts']] as const) {
      await restart('SIGKILL', () => records.write(childId, recordBeforeLastReport));
      await waitUntilListed(childId, true);
      await waitFor(() => resumedCountOf(conversationId) === resumedCount, 'its conversation is resumed', LINK_DEADLINE_MS);
      await say(report);
      const channels: AgentReadReply['channels'] = [];
      await waitDescribing(async () => {
        channels.push(...AgentReadReply.parse((await post('read', { child: 'steady agent' })).body).channels);
        return JSON.stringify(channels).includes(report);
      }, () => `${report} arrives: ${JSON.stringify(channels)}`);
      assert.deepEqual(channels.flatMap(({ dropped, entries }) => (entries.length === 0 ? [] : [[dropped, ...entries.map(({ text }) => text.includes(report))]])), [[0, true]], JSON.stringify(channels));
    }
    const typedCount = countOf('"typed"');
    assert.deepEqual((await post('send', { words: ['steady agent', 'Carry on'] })).body, { ok: true });
    await waitDescribing(() => countOf('"typed"') > typedCount, () => `the child is woken: ${agentLog()}`);
    const { cwd: worktreePath } = AgentLaunch.parse(JSON.parse(agentLog().split('\n').findLast((line) => line.includes('"cwd"')) ?? assert.fail('it never launched')));
    fs.writeFileSync(path.join(worktreePath, 'half-done.txt'), 'half');
    assert.deepEqual((await post('close', { child: 'steady agent', discard: true })).body, { ok: true, closed: childId });
    assert.ok(!fs.readFileSync(path.join(pair.home.folder, 'placed-children.json'), 'utf8').includes(childId), 'an answered close is already saved at home');
    assert.ok(!JSON.stringify((await post('sessions', {})).body).includes(childId), 'an answered close leaves the list at once');
    await restart('SIGKILL');
    await waitFor(() => records.pathOf(childId) === null, 'the closed child leaves no record', LINK_DEADLINE_MS);
    assert.ok(!fs.existsSync(worktreePath), 'a power cut does not undo the discard');
    await waitUntilLinked();
  });

  test('a child that ended while its home was away, on a machine that then restarted, still delivers its last words and how it ended', async (testContext) => {
    const pair = linkedPair();
    const { agentLog, records, restart, say, spawnIdle } = linkedDesktop(testContext, pair);
    const { childId } = await spawnIdle(verbsOf(runningParent(pair, testContext).parent, pair), 'finisher');
    const post = await restartWithParent(pair, testContext, async () => {
      await say('last words');
      await waitFor(() => records.childOf(childId)?.ending?.isSettled === true, 'its ending is recorded', LINK_DEADLINE_MS);
      await restart('SIGTERM');
    });
    const lastNews = await readUntil(post, 'finisher agent', agentLog, (text) => /last words[\s\S]*ended/.test(text));
    assert.ok(!lastNews.includes('no longer running'), lastNews);
    await waitFor(() => records.pathOf(childId) === null, 'the ended child leaves no record once its home knows', LINK_DEADLINE_MS);
  });

  test('a child cut off mid-turn on a machine with auto-resume off is reported as stopped, and a message starts it again', async (testContext) => {
    const pair = linkedPair();
    const { agentLog, conversationIdOf, records, restart, resumedCountOf, spawnAsking, waitUntilLinked, waitUntilListed } = linkedDesktop(testContext, pair);
    const post = verbsOf(runningParent(pair, testContext).parent, pair);
    const { childId } = await spawnAsking(post, 'parked');
    await waitFor(() => records.childOf(childId)?.project.wasWorking === true, 'it is recorded as working', LINK_DEADLINE_MS);
    await restart('SIGTERM', () => editConfig(pair.desktop, (config) => { Object.assign(config, { autoResume: false }); }));
    await waitUntilListed(childId, true);
    await readUntil(post, 'parked agent', agentLog, (text) => /stays stopped, because auto-resume is off there.*send it a message/.test(text));
    const conversationId = conversationIdOf(childId);
    assert.equal(resumedCountOf(conversationId), 0);
    assert.deepEqual((await post('send', { words: ['parked agent', 'Carry on'] })).body, { ok: true });
    await waitFor(() => resumedCountOf(conversationId) === 1, 'the message starts it again', LINK_DEADLINE_MS);
    assert.deepEqual((await post('close', { child: 'parked agent' })).body, { ok: true, closed: childId });
    await restart('SIGTERM', () => editConfig(pair.desktop, (config) => { Object.assign(config, { autoResume: true }); }));
    await waitUntilLinked();
  });

  test('a child on a machine waits there while its home is unpaired or its agent is missing, and ends once the machine is linked anew', async (testContext) => {
    const pair = linkedPair();
    const { home, desktop } = pair;
    const { agentLog, desktopView, records, restart, resumedCountOf, spawnIdle, waitUntilLinked, waitUntilListed } = linkedDesktop(testContext, pair);
    const post = verbsOf(runningParent(pair, testContext).parent, pair);
    const { childId, conversationId } = await spawnIdle(post, 'patient');
    const pairingsPath = path.join(desktop.folder, 'pairings.json');
    const savedPairings = fs.readFileSync(pairingsPath, 'utf8');
    const setAgent = (agentId: string) => {
      const { version, child } = records.read(childId);
      records.write(childId, { version, child: { ...child, agentId } });
    };

    await restart('SIGTERM', () => { assert.ok(pairingsOf(desktop).revokeDevice(records.childOf(childId)?.heldFor?.deviceId ?? assert.fail('no home is recorded')).ok); });
    await waitFor(async () => /no longer accepts this pairing/.test((await desktopView())?.problem ?? ''), 'the home is refused', LINK_DEADLINE_MS);
    assert.equal(resumedCountOf(conversationId), 0, 'an unpaired home has no session started for it');
    await restart('SIGTERM', () => {
      fs.writeFileSync(pairingsPath, savedPairings);
      setAgent('pack-that-is-gone');
    });
    await readUntil(post, 'patient agent', agentLog, (text) => text.includes('its agent pack-that-is-gone is not installed'));
    assert.match(JSON.stringify((await post('send', { words: ['patient agent', 'Carry on'] })).body), /has not started this session again/);
    await restart('SIGTERM', () => setAgent('claude-code'));
    await waitFor(() => resumedCountOf(conversationId) === 1, 'its session comes back with its agent', LINK_DEADLINE_MS);
    await waitUntilListed(childId, true);
    assert.deepEqual((await post('send', { words: ['patient agent', 'Carry on'] })).body, { ok: true });

    assert.equal((await runMachine(testContext, home, 'remove', 'Desk Top')).exitCode, 0);
    const added = await runMachine(testContext, home, 'add', 'Desk Top', remoteUrl(desktop), mintPairingLink(desktop));
    assert.equal(added.exitCode, 0, added.output);
    await waitUntilLinked();
    await waitUntilListed(childId, false);
    await waitFor(() => records.pathOf(childId) === null, 'nothing is left to start at the next boot', LINK_DEADLINE_MS);
  });
}

export { registerMachineRestartTests };
