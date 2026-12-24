import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type { ChildNewsFrame, MachineChildFrame } from '../../shared/contracts/machines.ts';
import { AgentReadReply } from '../../shared/contracts/session.ts';
import { restartHomeBackend } from './linked-pair.ts';
import { LINK_DEADLINE_MS, openDashboard } from './machine-frames.ts';
import { editConfig, linkFakeMachine, listMachines } from './machine-pair.ts';
import type { LinkedPair, Machine } from './machine-pair.ts';
import { registerMachinePowerTests } from './machine-power-cases.ts';
import { registerPhoneReplyTests } from './phone-replies.ts';
import { installFakeClaude, QUESTION, readUntil, registerPlacedChildTests, runningParent, verbsOf, waitDescribing } from './placed-children.ts';
import { waitFor } from './wait-for.ts';

function setParentResume(home: Machine, resumeSessionId: string | null, autoResume: boolean): void {
  editConfig(home, (config) => {
    Object.assign(config, { autoResume });
    Object.assign(config.projects[0], { resumeSessionId, wasActive: true });
  });
}

function newsFrame(childId: string, seq: number, text: string, overrides: Partial<ChildNewsFrame> = {}): ChildNewsFrame {
  return { type: 'child-news', childId, message: { seq, author: 'child', text, at: 1, wakes: true }, withdrawnSeqs: [], droppedCount: 0, hasEnded: false, isWorktreeKept: false, ...overrides };
}

function registerMachineChildTests(linkedPair: () => LinkedPair): void {
  registerPlacedChildTests(linkedPair);
  registerPhoneReplyTests(linkedPair);
  registerMachinePowerTests(linkedPair);
  test('a child on a machine outlives a restart of the home server, and is closed when its parent or the record of it does not come back', async (testContext) => {
    const pair = linkedPair();
    const { home, desktop } = pair;
    const agentLogPath = installFakeClaude(desktop);
    const agentLog = () => (fs.existsSync(agentLogPath) ? fs.readFileSync(agentLogPath, 'utf8') : '');
    const say = async (text: string) => {
      fs.writeFileSync(path.join(desktop.folder, 'bin', 'say.txt'), text);
      await waitDescribing(() => agentLog().includes(JSON.stringify({ said: text })), () => `the child said ${text}: ${agentLog()}`);
    };
    const desktopRowIds = async () => (await listMachines(testContext, home)).flatMap(({ entry, state, sessions }) => (entry.id === 'desk-top' && state === 'connected' ? sessions.map(({ id }) => id) : ['not connected']));
    const spawnAsking = async (post: ReturnType<typeof verbsOf>, name: string): Promise<string> => {
      const spawned = await post('spawn', { prompt: 'Build the index', name, machine: 'desk top' });
      assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
      const childId: string = spawned.body.sessionId;
      const askId = new RegExp(`${childId} ([\\w-]{8,})`).exec(await readUntil(post, `${name} agent`, agentLog, (text) => text.includes(QUESTION)))?.[1];
      assert.deepEqual((await post('answer', { child: `${name} agent`, ask: askId, answers: { [QUESTION]: 'sqlite' } })).body, { ok: true });
      return childId;
    };
    const rowOf = async (post: ReturnType<typeof verbsOf>, childId: string) => (await post('sessions', {})).body.sessions.find(({ id }: { id: string }) => id === childId);

    const beforeRestart = runningParent(pair, testContext);
    const survivorId = await spawnAsking(verbsOf(beforeRestart.parent, pair), 'survivor');
    await say('left unread');
    await waitDescribing(() => beforeRestart.typed.join('').includes('survivor agent'), () => `the parent is told: ${JSON.stringify(beforeRestart.typed)}`);
    await restartHomeBackend(pair, {
      whileStopped: async () => {
        setParentResume(home, randomUUID(), false);
        await say('said while home was away');
      },
      beforeLinksConnect: (homeBackend) => { runningParent({ homeBackend }, testContext); },
    });

    const parent = pair.homeBackend.getSession('home-laptop-notes') ?? assert.fail('the laptop has no session');
    const post = verbsOf(parent, pair);
    const news = await readUntil(post, 'survivor agent', agentLog, (text) => text.includes('said while home was away'));
    for (const text of ['left unread', 'said while home was away']) assert.equal(news.split(text).length, 2, `${text} arrives once: ${news}`);
    assert.ok(!news.includes('the index is built') && !news.includes(QUESTION), `what was read before the restart is not repeated: ${news}`);
    assert.equal((await rowOf(post, survivorId)).machine, 'Desk Top');
    assert.deepEqual((await post('send', { words: ['survivor agent', 'Carry on'] })).body, { ok: true });
    await waitDescribing(() => agentLog().includes('typed'), () => `the child is woken: ${agentLog()}`);
    assert.deepEqual((await post('close', { child: 'survivor agent' })).body, { ok: true, closed: survivorId });
    await waitFor(async () => !(await desktopRowIds()).includes(survivorId), 'the survivor is closed', LINK_DEADLINE_MS);

    const recordPath = path.join(home.folder, 'placed-children.json');
    for (const [name, sabotage] of [
      ['unrecorded', () => fs.writeFileSync(recordPath, fs.readFileSync(recordPath, 'utf8').slice(0, -20))],
      ['orphan', () => setParentResume(home, null, false)],
      ['unresumed', () => setParentResume(home, randomUUID(), true)],
    ] as const) {
      const childId = await spawnAsking(verbsOf(runningParent(pair, testContext).parent, pair), name);
      assert.ok((await desktopRowIds()).includes(childId));
      await restartHomeBackend(pair, { whileStopped: sabotage });
      await waitFor(async () => {
        const rowIds = await desktopRowIds();
        return !rowIds.includes('not connected') && !rowIds.includes(childId);
      }, `${name} is closed on its machine`, LINK_DEADLINE_MS);
      const returnedPost = verbsOf(runningParent(pair, testContext).parent, pair);
      await waitFor(async () => await rowOf(returnedPost, childId) === undefined, `${name} left the list of its parent`, LINK_DEADLINE_MS);
    }
  });

  test('a restart of the home server keeps what a parent was not told and what it stopped, and an unreadable record closes nothing', async (testContext) => {
    const pair = linkedPair();
    const { home } = pair;
    const recordPath = path.join(home.folder, 'placed-children.json');
    const recorded = () => JSON.parse(fs.readFileSync(recordPath, 'utf8')).placements;
    const framesOnConnect: MachineChildFrame[] = [];
    const closedIds: string[] = [];
    let isAnsweringCloses = true;
    const fakeMachine = await linkFakeMachine(testContext, home, 'relay', framesOnConnect, { answerPage: (request, response) => {
      const closedId = /children\/([^/]+)\/close$/.exec(request.url ?? '')?.[1];
      if (closedId !== undefined && !isAnsweringCloses) {
        response.destroy();
        return;
      }
      if (closedId !== undefined) closedIds.push(closedId);
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    } });
    const waitForRelay = () => waitFor(async () => (await listMachines(testContext, home)).some(({ entry, state }) => entry.id === 'relay' && state === 'connected'), 'the relay is linked', LINK_DEADLINE_MS);
    const restart = async (whileStopped: () => void) => {
      await restartHomeBackend(pair, {
        whileStopped: () => {
          setParentResume(home, randomUUID(), false);
          whileStopped();
        },
        beforeLinksConnect: (homeBackend) => { runningParent({ homeBackend }, testContext); },
      });
      await waitForRelay();
      return verbsOf(pair.homeBackend.getSession('home-laptop-notes') ?? assert.fail('the laptop has no session'), pair);
    };
    const readOf = async (post: ReturnType<typeof verbsOf>, child: string) => {
      const [channel] = AgentReadReply.parse((await post('read', { child })).body).channels;
      return { dropped: channel.dropped, texts: channel.entries.map(({ text }) => text).join('\n') };
    };

    await waitForRelay();
    const firstPost = verbsOf(runningParent(pair, testContext).parent, pair);
    const spawnOnRelay = async (name: string): Promise<string> => {
      const spawned = await firstPost('spawn', { prompt: 'Build it', name, machine: 'relay' });
      assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
      return spawned.body.sessionId;
    };
    const gappyId = await spawnOnRelay('gappy');
    const lostId = await spawnOnRelay('lost');
    const endedId = await spawnOnRelay('ended');
    const gappyNews = newsFrame(gappyId, 6, 'sixth', { droppedCount: 5 });
    fakeMachine.sendFrame(newsFrame(lostId, 1, 'lost report'));
    fakeMachine.sendFrame(newsFrame(endedId, 1, 'final report', { hasEnded: true }));
    fakeMachine.sendFrame({ type: 'children-listed', childIds: [gappyId, endedId] });
    fakeMachine.sendFrame(gappyNews);
    await waitFor(() => recorded()[gappyId]?.unreadDroppedCount === 5, 'the news is recorded', LINK_DEADLINE_MS);

    framesOnConnect.push({ type: 'children-listed', childIds: [gappyId] }, gappyNews);
    const otherConfigKey = `config-trial.json/${lostId}`;
    const secondPost = await restart(() => {
      const placements = recorded();
      fs.writeFileSync(recordPath, JSON.stringify({ version: 1, placements: { ...placements, [otherConfigKey]: placements[lostId] } }));
    });
    await waitFor(async () => (await readOf(secondPost, 'lost agent')).texts.includes('no longer running on relay'), 'the parent is told of the lost child', LINK_DEADLINE_MS);
    assert.match((await readOf(secondPost, 'ended agent')).texts, /had ended on relay/);
    assert.deepEqual(await readOf(secondPost, 'gappy agent'), { dropped: 5, texts: 'sixth' });

    const setAsidePath = `${recordPath}.aside`;
    await restart(() => {
      assert.deepEqual(Object.keys(recorded()).sort(), [gappyId, otherConfigKey].sort());
      fs.renameSync(recordPath, setAsidePath);
      fs.mkdirSync(recordPath);
    });
    await restart(() => {
      fs.rmdirSync(recordPath);
      fs.renameSync(setAsidePath, recordPath);
    });
    assert.ok(!closedIds.includes(gappyId), 'an unreadable record closes nothing');

    isAnsweringCloses = false;
    pair.homeBackend.getSession('home-laptop-notes')?.killSession();
    await restart(() => { isAnsweringCloses = true; });
    await waitFor(() => closedIds.includes(gappyId), 'the child of a stopped parent is closed after a restart', LINK_DEADLINE_MS);
  });

  test('a parent killed while a machine is starting its child leaves no session there', async (testContext) => {
    const pair = linkedPair();
    const { parent } = runningParent(pair, testContext);
    const post = verbsOf(parent, pair);
    const dashboard = await openDashboard(testContext, pair.home.localPort);
    const askedPaths: string[] = [];
    await linkFakeMachine(testContext, pair.home, 'slowpoke', [], { answerPage: (request, response) => {
      askedPaths.push(request.url ?? '');
      if (askedPaths.length === 1) parent.killSession();
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    } });
    await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.id === 'slowpoke' && frame.machine.state === 'connected', 'the slow machine is linked');
    const spawned = await post('spawn', { prompt: 'Build it', name: `late\t${'x'.repeat(195)}`, machine: 'slowpoke' });
    assert.equal(spawned.status, 409, JSON.stringify(spawned.body));
    await waitFor(() => askedPaths.some((askedPath) => askedPath.endsWith('/close')), 'the machine is told to close it', LINK_DEADLINE_MS);
    assert.equal(parent.agentSpawnBudget().liveChildren, 0);
  });
}

export { registerMachineChildTests };
