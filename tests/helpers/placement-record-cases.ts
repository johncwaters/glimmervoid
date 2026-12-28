import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

import { bootSecondHome } from './linked-pair.ts';
import { LINK_DEADLINE_MS } from './machine-frames.ts';
import { editConfig, linkFakeMachine, listMachines, mintPairingLink, remoteUrl, runMachine, storedCredentials } from './machine-pair.ts';
import type { LinkedPair, Machine } from './machine-pair.ts';
import { installFakeClaude, QUESTION, readUntil, restartWithParent, runningParent, verbsOf } from './placed-children.ts';
import { waitFor } from './wait-for.ts';

type Post = ReturnType<typeof verbsOf>;

const recordPathOf = (home: Machine): string => path.join(home.folder, 'placed-children.json');
const recordedKeys = (home: Machine): string[] => Object.keys(JSON.parse(fs.readFileSync(recordPathOf(home), 'utf8')).placements).sort();

async function waitForDesktopRows(testContext: TestContext, home: Machine, childIds: string[]): Promise<void> {
  await waitFor(async () => {
    const desktop = (await listMachines(testContext, home)).find(({ entry }) => entry.id === 'desk-top');
    return desktop?.state === 'connected' && childIds.every((childId) => desktop.sessions.some(({ id }) => id === childId));
  }, `the desktop runs ${childIds.join(', ')}`, LINK_DEADLINE_MS);
}

async function spawnOnDesktop(post: Post, name: string): Promise<string> {
  const spawned = await post('spawn', { prompt: 'Build the index', name, machine: 'desk top' });
  assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
  return spawned.body.sessionId;
}

async function closeAll(post: Post, childIds: string[]): Promise<void> {
  for (const childId of childIds) assert.deepEqual((await post('close', { child: childId, discard: true })).body, { ok: true, closed: childId });
}

function registerBadRecordTests(linkedPair: () => LinkedPair): void {
  test('a placement record that cannot be read whole closes no child, is left alone and refuses new placements until it is repaired', async (testContext) => {
    const pair = linkedPair();
    const { home } = pair;
    installFakeClaude(pair.desktop);
    const recordPath = recordPathOf(home);
    const keeperId = await spawnOnDesktop(verbsOf(runningParent(pair, testContext).parent, pair), 'keeper');
    const goodText = fs.readFileSync(recordPath, 'utf8');
    const goodRecord = JSON.parse(goodText);
    const refusalOf = async (post: Post): Promise<string> => {
      await waitForDesktopRows(testContext, home, [keeperId]);
      const refused = await post('spawn', { prompt: 'Build it', machine: 'desk top' });
      assert.equal(refused.status, 503, JSON.stringify(refused.body));
      assert.ok(refused.body.error.includes(recordPath), refused.body.error);
      return refused.body.error;
    };

    for (const [badText, reason] of [
      [goodText.slice(0, -20), /JSON/],
      [JSON.stringify({ ...goodRecord, version: 2, addedLater: true }), /another Glimmervoid release/],
      [JSON.stringify({ version: 1, placements: { ...goodRecord.placements, 'config-trial.json/bad': { childId: 'bad' } } }), /config-trial\.json\/bad/],
    ] as const) {
      const post = await restartWithParent(pair, testContext, () => { fs.writeFileSync(recordPath, badText); });
      assert.match(await refusalOf(post), reason);
      assert.equal(fs.readFileSync(recordPath, 'utf8'), badText);
    }

    const postAfterFailedRead = await restartWithParent(pair, testContext, () => {
      fs.rmSync(recordPath);
      fs.mkdirSync(recordPath);
    });
    assert.match(await refusalOf(postAfterFailedRead), /EISDIR/);
    fs.rmdirSync(recordPath);
    fs.writeFileSync(recordPath, goodText);
    const latecomerId = await spawnOnDesktop(postAfterFailedRead, 'latecomer');
    assert.deepEqual(recordedKeys(home), [keeperId, latecomerId].sort());

    const postAfterRepair = await restartWithParent(pair, testContext, () => {});
    await waitForDesktopRows(testContext, home, [keeperId, latecomerId]);
    await closeAll(postAfterRepair, [keeperId, latecomerId]);
  });

  test('a child whose placement cannot be recorded once its machine started it is closed there and refused', async (testContext) => {
    const pair = linkedPair();
    const recordPath = recordPathOf(pair.home);
    const askedPaths: string[] = [];
    await linkFakeMachine(testContext, pair.home, 'saboteur', [], { answerPage: (request, response) => {
      askedPaths.push(request.url ?? '');
      if (askedPaths.length === 1) fs.writeFileSync(recordPath, '{');
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    } });
    testContext.after(() => fs.rmSync(recordPath, { force: true }));
    const { parent } = runningParent(pair, testContext);
    const liveChildrenBefore = parent.agentSpawnBudget().liveChildren;
    const refused = await verbsOf(parent, pair)('spawn', { prompt: 'Build it', machine: 'saboteur' });
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.ok(refused.body.error.includes(recordPath), refused.body.error);
    await waitFor(() => askedPaths.some((askedPath) => askedPath.endsWith('/close')), 'the machine is told to close it', LINK_DEADLINE_MS);
    assert.equal(parent.agentSpawnBudget().liveChildren, liveChildrenBefore, 'the refused child does not count as running');
    const spawnsAsked = () => askedPaths.filter((askedPath) => !askedPath.endsWith('/close')).length;
    assert.equal((await verbsOf(parent, pair)('spawn', { prompt: 'Build it', machine: 'saboteur' })).status, 503);
    assert.equal(spawnsAsked(), 1, 'a placement that cannot be recorded never reaches the machine');
  });
}

function registerSharedHomeTest(linkedPair: () => LinkedPair): void {
  test('two configs sharing one home keep each other\'s placements', async (testContext) => {
    const pair = linkedPair();
    const { home, desktop } = pair;
    const trial = await bootSecondHome(pair, 'config-trial.json');
    testContext.after(async () => {
      await runMachine(testContext, trial.home, 'remove', 'Desk Top');
      await trial.stop();
    });
    const linked = await runMachine(testContext, trial.home, 'add', 'Desk Top', remoteUrl(desktop), mintPairingLink(desktop));
    assert.equal(linked.exitCode, 0, linked.output);
    const post = verbsOf(runningParent(pair, testContext).parent, pair);
    const trialPost = verbsOf(runningParent(trial, testContext).parent, trial);
    const [childId, trialChildId] = await Promise.all([spawnOnDesktop(post, 'first'), spawnOnDesktop(trialPost, 'first trial')]);
    const trialKey = `config-trial.json/${trialChildId}`;
    assert.deepEqual(recordedKeys(home), [childId, trialKey].sort());

    const returnedPost = await restartWithParent(pair, testContext, () => {});
    await waitForDesktopRows(testContext, home, [childId]);
    await closeAll(returnedPost, [childId]);
    await waitFor(() => !recordedKeys(home).includes(childId), 'the closed child leaves the record', LINK_DEADLINE_MS);
    assert.deepEqual(recordedKeys(home), [trialKey]);
    await closeAll(trialPost, [trialChildId]);
  });
}

function registerEndedChildTest(linkedPair: () => LinkedPair): void {
  test('a child that had ended reads as ended after a restart of the home server, wakes no machine and keeps its unread news', async (testContext) => {
    const pair = linkedPair();
    const { home, desktop } = pair;
    installFakeClaude(desktop);
    const post = verbsOf(runningParent(pair, testContext).parent, pair);
    const endedId = await spawnOnDesktop(post, 'goner');
    const isListed = async (currentPost: Post) => (await currentPost('sessions', {})).body.sessions.some(({ id }: { id: string }) => id === endedId);
    const news = await readUntil(post, 'goner agent', () => '', (text) => text.includes(QUESTION));
    const ask = new RegExp(`${endedId} ([\\w-]{8,})`).exec(news)?.[1];
    assert.deepEqual((await post('answer', { child: 'goner agent', ask, answers: { [QUESTION]: 'sqlite' } })).body, { ok: true });
    const recordPath = recordPathOf(home);
    fs.renameSync(recordPath, `${recordPath}.aside`);
    fs.mkdirSync(recordPath);
    fs.writeFileSync(path.join(desktop.folder, 'bin', 'say.txt'), 'last words');
    await waitFor(async () => !(await isListed(post)), 'the child ended', LINK_DEADLINE_MS);
    assert.equal((await post('spawn', { prompt: 'Build it', machine: 'desk top' })).status, 503, 'the end could not be saved');
    fs.rmdirSync(recordPath);
    fs.renameSync(`${recordPath}.aside`, recordPath);

    const wokenPath = path.join(home.folder, 'woken');
    const setDesktop = (fields: Record<string, unknown>) => editConfig(home, (config) => { Object.assign(config.machines?.find(({ id }) => id === 'desk-top') ?? assert.fail('the desktop is not linked'), fields); });
    const bringDesktopBack = () => setDesktop({ url: remoteUrl(desktop), wakeCommand: null, wakeDeadlineSeconds: null });
    testContext.after(bringDesktopBack);
    const postWhileAway = await restartWithParent(pair, testContext, () => setDesktop({ url: 'http://127.0.0.1:9', wakeCommand: [process.execPath, '-e', `fs.writeFileSync(${JSON.stringify(wokenPath)}, '')`], wakeDeadlineSeconds: 5 }));
    assert.equal(await isListed(postWhileAway), false);
    const sent = await postWhileAway('send', { words: ['goner agent', 'more'] });
    assert.equal(sent.status, 409, JSON.stringify(sent.body));
    assert.match(sent.body.error, /goner agent has ended/);
    assert.equal(fs.existsSync(wokenPath), false);

    bringDesktopBack();
    await readUntil(postWhileAway, 'goner agent', () => '', (text) => /last words[\s\S]*ended/.test(text));
    await waitFor(() => !recordedKeys(home).includes(endedId), 'the child leaves the record once its news is read', LINK_DEADLINE_MS);
  });
}

function registerRefusedRemovalTest(linkedPair: () => LinkedPair): void {
  test('a machine whose removal is refused keeps its pairing', async (testContext) => {
    const { home } = linkedPair();
    const configText = fs.readFileSync(home.configPath, 'utf8');
    const credentialsBefore = storedCredentials(home);
    assert.ok('desk-top' in credentialsBefore);
    fs.writeFileSync(home.configPath, '{');
    const refused = await runMachine(testContext, home, 'remove', 'Desk Top').finally(() => fs.writeFileSync(home.configPath, configText));
    assert.equal(refused.exitCode, 1, refused.output);
    assert.match(refused.output, /was not removed: config\.json was not saved/);
    assert.deepEqual(storedCredentials(home), credentialsBefore);
  });
}

function registerPlacementRecordTests(linkedPair: () => LinkedPair): void {
  registerBadRecordTests(linkedPair);
  registerSharedHomeTest(linkedPair);
  registerEndedChildTest(linkedPair);
  registerRefusedRemovalTest(linkedPair);
}

export { registerPlacementRecordTests };
