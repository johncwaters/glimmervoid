import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';

import type { ChildMachines } from '../server/machines/child-machines.ts';
import { createMachineLinkEndpoint } from '../server/machines/link-endpoint.ts';
import { createLinkedVaults } from '../server/machines/linked-vaults.ts';
import { createHomeVault } from '../server/secrets/home-vault.ts';
import type { HomeVault } from '../server/secrets/home-vault.ts';
import { withAllowedNames } from '../server/secrets/core/secrets-broker-core.ts';
import { createSecretsBroker } from '../server/secrets/secrets-broker.ts';
import { LINKED_HOME_HEADER, LINKED_HOME_PROTOCOL_HEADER, MACHINE_VAULT_ANSWER_ROUTE, MACHINE_VAULT_CARD_ROUTE, MachineVaultFrame, ReceivedVaultFrame, VaultAnswer, VaultCardNotice } from '../shared/contracts/machines.ts';
import { waitFor } from './helpers/wait-for.ts';

const HOME = { homeId: '11111111-1111-4111-8111-111111111111', deviceId: 'laptop-device' };
const SESSION = { id: 'agent-session', project: '/work/app', cwd: '/work/app' };
const PROJECT_AT_HOME = 'machine:laptop:/work/app';

function vaultHolding(valueByName: Record<string, string>) {
  const world = { valueByName, savedSecrets: {} as unknown, slowRead: Promise.resolve() };
  const broker = createSecretsBroker({
    readSecrets: () => world.savedSecrets,
    writeSecrets: async (mutate) => {
      const nextSecrets = mutate(world.savedSecrets);
      if (nextSecrets !== null) world.savedSecrets = nextSecrets;
      return nextSecrets !== null;
    },
    currentSource: () => ({ manager: 'age' }),
    readSecret: async (_source, name) => {
      if (name === 'SLOW_KEY') await world.slowRead;
      return world.valueByName[name] === undefined ? { failure: { kind: 'not-found', message: `No ${name}`, detail: '' } } : { value: world.valueByName[name] };
    },
    saveToAgeFile: async (name, value) => {
      world.valueByName[name] = value;
      return null;
    },
    removeFromAgeFile: async (name) => {
      delete world.valueByName[name];
      return null;
    },
    listAgeFileNames: async () => Object.keys(world.valueByName).sort(),
  });
  return { world, broker };
}

function linkedVaults(testContext: TestContext, { homeValues = {}, machineValues = {}, askRoundMs = 5000 }: { homeValues?: Record<string, string>; machineValues?: Record<string, string>; askRoundMs?: number } = {}) {
  for (const method of ['log', 'warn'] as const) testContext.mock.method(console, method, () => {});
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-vault-'));
  testContext.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const atHome = vaultHolding(homeValues);
  const onMachine = vaultHolding(machineValues);
  const link = { isConnected: true, isTrusted: true, isAnswerLost: false, hasLinkedMachines: false, isLinkedAtHome: true, machineStoreId: 'age1machine' };
  const sessionIds = new Set([SESSION.id]);
  const alerts: string[] = [];
  const sentFrames: MachineVaultFrame[] = [];
  const events: ChildMachines['events'] = new EventEmitter();
  let vault: HomeVault;
  const bootHome = (broker: typeof atHome.broker, homeEvents: ChildMachines['events']) => createLinkedVaults({
    broker,
    listingWaitMs: 20,
    ownStoreId: async () => 'age1home',
    isSessionOf: (machineId, sessionId) => machineId === 'laptop' && sessionIds.has(sessionId),
    machines: {
      events: homeEvents,
      views: () => (link.isLinkedAtHome ? [{ entry: { id: 'laptop' } }] : []) as ReturnType<ChildMachines['views']>,
      ask: async (_machineId, route, body) => {
        if (!link.isConnected || link.isAnswerLost) return { kind: 'unanswered' };
        const crossed: unknown = JSON.parse(JSON.stringify(body));
        if (route === MACHINE_VAULT_ANSWER_ROUTE) vault.takeAnswer(HOME, VaultAnswer.parse(crossed));
        if (route === MACHINE_VAULT_CARD_ROUTE) vault.noteCard(HOME, VaultCardNotice.parse(crossed));
        return { kind: 'answered', status: 200, reply: { ok: true } };
      },
    },
  });
  bootHome(atHome.broker, events);
  const restartHome = () => {
    events.removeAllListeners();
    bootHome(vaultHolding(homeValues).broker, events);
  };
  const bootVault = () => createHomeVault({
    configPath: path.join(folder, `${path.basename(folder)}.json`),
    ownBroker: onMachine.broker,
    ownAgeFile: {
      storedNames: async () => Object.keys(onMachine.world.valueByName),
      read: async (name) => ({ value: onMachine.world.valueByName[name] }),
      recipient: async () => link.machineStoreId,
    },
    askRoundMs,
    hasLinkedMachines: () => link.hasLinkedMachines,
    isDeviceTrusted: () => link.isTrusted,
    isVaultHomeConnected: () => link.isConnected,
    sendToHome: (_home, frame) => {
      if (!link.isConnected) return;
      const crossed = MachineVaultFrame.parse(JSON.parse(JSON.stringify(frame)));
      sentFrames.push(crossed);
      events.emit('vaultFrame', 'laptop', crossed);
    },
    alertSession: (sessionId, names) => { alerts.push(`${sessionId} ${names.join()}`); },
  });
  vault = bootVault();
  const cardAtHome = () => atHome.broker.requestsSnapshot()[SESSION.id];
  const decideAtHome = (choice: 'allow-always' | 'allow-once' | 'deny') => atHome.broker.decide({ id: SESSION.id, choice, names: cardAtHome()?.names ?? [], newValuesByName: {} });
  return { atHome, decideAtHome, onMachine, link, sessionIds, alerts, sentFrames, events, cardAtHome, vault, restartHome, restartMachine: () => { vault = bootVault(); return vault; } };
}

async function settledSoon<Value>(pending: Promise<Value>): Promise<Value> {
  let isSettled = false;
  const noted = pending.finally(() => { isSettled = true; });
  await waitFor(() => isSettled, 'the request settled');
  return noted;
}

const statusOf = (reply: { results: { status: string }[] }): string => reply.results.map(({ status }) => status).join();

test('an agent on a linked machine gets a value from the home vault once the operator allows it at home', async (testContext) => {
  const { atHome, decideAtHome, onMachine, alerts, vault, cardAtHome } = linkedVaults(testContext, { homeValues: { API_KEY: 'home-value' } });
  vault.homeJoined(HOME);
  assert.equal(statusOf(await vault.needWithin(SESSION, ['API_KEY'], 'to deploy', 0)), 'pending');
  assert.equal(cardAtHome()?.reason, 'to deploy');
  assert.deepEqual(onMachine.broker.requestsSnapshot(), {}, 'the machine raises no card of its own');
  await waitFor(() => vault.isAsking(SESSION.id), 'the machine knows its session waits');
  assert.deepEqual(alerts, ['agent-session API_KEY']);
  assert.equal(await decideAtHome('allow-always'), null);
  await waitFor(() => cardAtHome() === undefined && !vault.isAsking(SESSION.id), 'the card closed on both sides');
  assert.deepEqual((await vault.envFor(SESSION, ['API_KEY'])).valuesByName, { API_KEY: 'home-value' });
  assert.deepEqual(onMachine.broker.deliveredValuesOf(SESSION.id), ['home-value'], 'the machine masks the value in its terminal');
  assert.ok(JSON.stringify(atHome.world.savedSecrets).includes(PROJECT_AT_HOME));
  assert.equal(statusOf(await atHome.broker.needWithin({ ...SESSION, id: 'home-session' }, ['API_KEY'], null, 0)), 'pending', 'the same path at home is another project');
});

test('a request survives a dropped link and runs once at home', async (testContext) => {
  const { atHome, decideAtHome, link, sentFrames, vault, cardAtHome } = linkedVaults(testContext, { homeValues: { API_KEY: 'home-value' } });
  vault.homeJoined(HOME);
  const waiting = vault.needWithin(SESSION, ['API_KEY'], null, 30_000);
  await waitFor(() => cardAtHome() !== undefined, 'the card shows');
  const decided = testContext.mock.method(atHome.broker, 'needWithin');
  link.isAnswerLost = true;
  assert.equal(await decideAtHome('allow-once'), null);
  await waitFor(() => cardAtHome() === undefined, 'the value was read');
  link.isAnswerLost = false;
  vault.homeJoined(HOME);
  assert.equal(statusOf(await waiting), 'delivered');
  assert.equal(sentFrames.filter(({ ask }) => ask.kind === 'need').length, 2);
  assert.equal(decided.mock.callCount(), 0, 'the second frame starts no second request');
});

test('an answer reaches the linked agent while home still reads a value for another session', async (testContext) => {
  const { atHome, decideAtHome, vault, cardAtHome } = linkedVaults(testContext, { homeValues: { API_KEY: 'home-value', SLOW_KEY: 'slow-value' } });
  let finishSlowRead = (): void => {};
  atHome.world.slowRead = new Promise((resolve) => { finishSlowRead = resolve; });
  atHome.world.savedSecrets = withAllowedNames({}, '/work/slow', ['SLOW_KEY'], true);
  vault.homeJoined(HOME);
  const waiting = vault.needWithin(SESSION, ['API_KEY'], null, 30_000);
  await waitFor(() => cardAtHome() !== undefined, 'the card shows');
  const slowAsk = atHome.broker.needWithin({ id: 'slow-session', project: '/work/slow', cwd: '/work/slow' }, ['SLOW_KEY'], null, 30_000);
  await waitFor(() => atHome.broker.requestsSnapshot()['slow-session']?.phase === 'reading', 'the slow read runs');
  assert.equal(await decideAtHome('allow-once'), null);
  assert.equal(statusOf(await settledSoon(waiting)), 'delivered');
  finishSlowRead();
  assert.equal(statusOf(await slowAsk), 'delivered');
});

test('while home is away a request fails with the reason, and the machine never opens its own vault', async (testContext) => {
  const { link, vault, onMachine } = linkedVaults(testContext, { machineValues: { API_KEY: 'machine-value' }, askRoundMs: 5 });
  link.isConnected = false;
  vault.homeJoined(HOME);
  const [reply, reading] = await settledSoon(Promise.all([vault.needWithin(SESSION, ['API_KEY'], null, 0), vault.envFor(SESSION, ['API_KEY'])]));
  assert.equal(statusOf(reply), 'failed');
  assert.match(reply.results[0].note, /main machine, which is not connected/);
  assert.deepEqual(reading.valuesByName, {});
  assert.deepEqual(onMachine.broker.requestsSnapshot(), {});
});

test('the vault home holds through a restart and ends with its pairing', async (testContext) => {
  const { link, vault, restartMachine, onMachine, cardAtHome } = linkedVaults(testContext);
  await vault.needWithin(SESSION, ['API_KEY'], null, 0);
  assert.ok(onMachine.broker.requestsSnapshot()[SESSION.id], 'a machine no home linked asks on its own card');
  vault.homeJoined(HOME);
  assert.deepEqual(onMachine.broker.requestsSnapshot(), {}, 'its own card closes once home holds the vault');
  const restarted = restartMachine();
  await restarted.needWithin(SESSION, ['API_KEY'], null, 0);
  assert.ok(cardAtHome());
  restarted.homeJoined({ homeId: '22222222-2222-4222-8222-222222222222', deviceId: 'other-device' });
  await restarted.needWithin(SESSION, ['SECOND_KEY'], null, 0);
  assert.deepEqual(cardAtHome()?.names, ['API_KEY', 'SECOND_KEY'], 'a second home does not take over');
  link.isTrusted = false;
  await restarted.needWithin(SESSION, ['API_KEY'], null, 0);
  assert.ok(onMachine.broker.requestsSnapshot()[SESSION.id], 'a revoked pairing gives the machine its own vault back');
});

test('a machine that links others keeps its own vault', async (testContext) => {
  const { link, vault, onMachine, cardAtHome } = linkedVaults(testContext);
  link.hasLinkedMachines = true;
  vault.homeJoined(HOME);
  await vault.needWithin(SESSION, ['API_KEY'], null, 0);
  assert.equal(cardAtHome(), undefined);
  assert.ok(onMachine.broker.requestsSnapshot()[SESSION.id]);
});

test('home answers only for a session the machine holds, and forgets it with the session and the machine', async (testContext) => {
  const { atHome, decideAtHome, link, sessionIds, events, vault, cardAtHome } = linkedVaults(testContext, { homeValues: { API_KEY: 'home-value' } });
  vault.homeJoined(HOME);
  const refused = await settledSoon(vault.needWithin({ ...SESSION, id: 'a-home-session' }, ['API_KEY'], null, 0));
  assert.match(refused.results[0].note, /does not list this session/);
  await vault.needWithin(SESSION, ['API_KEY'], null, 0);
  await decideAtHome('allow-always');
  await waitFor(() => cardAtHome() === undefined, 'approved');
  await vault.needWithin(SESSION, ['OTHER_KEY'], null, 0);
  assert.ok(cardAtHome());
  sessionIds.clear();
  events.emit('change', { entry: { id: 'laptop' }, state: 'connected', isPartial: false } as never, null as never);
  assert.equal(cardAtHome(), undefined, 'the card leaves with the session');
  link.isLinkedAtHome = false;
  events.emit('removed', 'laptop');
  await waitFor(() => !JSON.stringify(atHome.world.savedSecrets).includes(PROJECT_AT_HOME), 'an unlinked machine leaves no approval behind');
});

test('a pack server starts without a name denied at home and with the ones allowed', async (testContext) => {
  const { decideAtHome, vault, cardAtHome } = linkedVaults(testContext, { homeValues: { DENIED_KEY: 'denied-value', PACK_KEY: 'pack-value' } });
  vault.homeJoined(HOME);
  await vault.needWithin(SESSION, ['DENIED_KEY'], null, 0);
  assert.equal(await decideAtHome('deny'), null);
  const hold = await vault.holdForLaunch(SESSION, ['DENIED_KEY', 'PACK_KEY'], 'a pack server');
  assert.ok('held' in hold);
  await waitFor(() => cardAtHome()?.names.join() === 'PACK_KEY', 'only the open name is asked for');
  await decideAtHome('allow-once');
  assert.deepEqual(await hold.held, { valuesByName: { PACK_KEY: 'pack-value' } });
});

test('values saved on a linked machine move home, and a clash keeps both', async (testContext) => {
  const { atHome, onMachine, vault } = linkedVaults(testContext, { homeValues: { SAME: 'same', CLASH: 'home-value' }, machineValues: { SAME: 'same', CLASH: 'machine-value', TOO_LONG: 'x'.repeat(1_000_000), ONLY_HERE: 'moved-value' } });
  vault.homeJoined(HOME);
  await waitFor(() => Object.keys(onMachine.world.valueByName).join() === 'CLASH,TOO_LONG', 'all home can take left the machine');
  assert.deepEqual(atHome.world.valueByName, { SAME: 'same', CLASH: 'home-value', ONLY_HERE: 'moved-value' });
  assert.equal(onMachine.world.valueByName.CLASH, 'machine-value');
});

test('a value stays on the machine when home does not confirm it', async (testContext) => {
  const { atHome, link, onMachine, vault } = linkedVaults(testContext, { machineValues: { ONLY_HERE: 'moved-value' } });
  link.isAnswerLost = true;
  vault.homeJoined(HOME);
  await waitFor(() => atHome.world.valueByName.ONLY_HERE === 'moved-value', 'home saved it');
  assert.deepEqual(onMachine.world.valueByName, { ONLY_HERE: 'moved-value' });
  link.isAnswerLost = false;
  vault.homeJoined(HOME);
  await waitFor(() => Object.keys(onMachine.world.valueByName).length === 0, 'the next connection ends the move');
});

test('an answer lost on the way is sent again while the link stays up, and runs once', async (testContext) => {
  const { atHome, link, sentFrames, vault } = linkedVaults(testContext, { homeValues: { API_KEY: 'home-value' }, askRoundMs: 5 });
  vault.homeJoined(HOME);
  const asked = testContext.mock.method(atHome.broker, 'needWithin');
  link.isAnswerLost = true;
  const waiting = vault.needWithin(SESSION, ['API_KEY'], null, 0);
  await waitFor(() => sentFrames.filter(({ ask }) => ask.kind === 'need').length >= 2, 'the machine asked again');
  link.isAnswerLost = false;
  assert.equal(statusOf(await settledSoon(waiting)), 'pending');
  assert.equal(asked.mock.callCount(), 1);
});

test('a connected home that never answers ends the request with the reason', async (testContext) => {
  const { link, vault } = linkedVaults(testContext, { homeValues: { API_KEY: 'home-value' }, askRoundMs: 5 });
  vault.homeJoined(HOME);
  link.isAnswerLost = true;
  const reply = await settledSoon(vault.needWithin(SESSION, ['API_KEY'], null, 0));
  assert.match(reply.results[0].note, /connected but did not answer/);
});

test('requests open on the machine continue at home once home first joins', async (testContext) => {
  const { onMachine, decideAtHome, vault, cardAtHome } = linkedVaults(testContext, { homeValues: { API_KEY: 'home-value', PACK_KEY: 'pack-value', SEEN_KEY: 'seen-value' } });
  onMachine.broker.noteDelivered(SESSION.id, ['shown-before']);
  await vault.needWithin(SESSION, ['SEEN_KEY'], 'asked before the link', 0);
  const waiting = vault.needWithin(SESSION, ['API_KEY'], null, 30_000);
  const hold = await vault.holdForLaunch(SESSION, ['PACK_KEY'], 'a pack server');
  await waitFor(() => onMachine.broker.requestsSnapshot()[SESSION.id]?.names.length === 3, 'the machine asks on its own card');
  vault.homeJoined(HOME);
  await waitFor(() => cardAtHome()?.names.length === 3, 'home asks for all of them');
  assert.deepEqual(onMachine.broker.requestsSnapshot(), {});
  await decideAtHome('allow-always');
  assert.equal(statusOf(await waiting), 'delivered');
  assert.ok('held' in hold);
  assert.deepEqual(await hold.held, { valuesByName: { PACK_KEY: 'pack-value' } });
  assert.ok(onMachine.broker.deliveredValuesOf(SESSION.id).includes('shown-before'), 'values shown before stay masked');
});

test('the machine drops a request home no longer holds', async (testContext) => {
  const { vault, restartHome } = linkedVaults(testContext);
  vault.homeJoined(HOME);
  await vault.needWithin(SESSION, ['API_KEY'], null, 0);
  await waitFor(() => vault.isAsking(SESSION.id), 'the request is open');
  restartHome();
  vault.homeJoined(HOME);
  await waitFor(() => !vault.isAsking(SESSION.id), 'a restarted home holds no card');
});

test('pack settings and a vault file both machines share stay where they are', async (testContext) => {
  const { atHome, link, onMachine, vault } = linkedVaults(testContext, { machineValues: { GLIMMERVOID_PACK_DEMO__API_KEY: 'pack-secret', ONLY_HERE: 'moved-value' } });
  link.machineStoreId = 'age1home';
  const taken = testContext.mock.method(atHome.broker, 'takeValue');
  const warned = testContext.mock.method(console, 'warn', () => {});
  vault.homeJoined(HOME);
  await waitFor(() => warned.mock.calls.some(({ arguments: [line] }) => String(line).includes('same vault file')), 'home refused the move');
  assert.equal(taken.mock.callCount(), 0);
  link.machineStoreId = 'age1machine';
  vault.homeJoined(HOME);
  await waitFor(() => onMachine.world.valueByName.ONLY_HERE === undefined, 'the agent value moved');
  assert.deepEqual(onMachine.world.valueByName, { GLIMMERVOID_PACK_DEMO__API_KEY: 'pack-secret' });
});

test('home refuses a kind of request it does not know instead of staying silent', () => {
  const askId = '33333333-3333-4333-8333-333333333333';
  assert.deepEqual(ReceivedVaultFrame.parse({ type: 'vault-ask', askId, ask: { kind: 'from-a-newer-machine' } }), { type: 'vault-ask', askId, ask: null });
});

test('a home from before the shared vault links but never counts as the vault', async (testContext) => {
  const joinedHomes: string[] = [];
  const endpoint = createMachineLinkEndpoint({
    listSessions: () => [], lastWorkedAtOf: () => null, repositoryKeyOf: () => null, alertOf: () => null,
    savedConfigSettled: async () => {}, nextSessionWakeAt: () => null, build: 'test', isRemoteRequest: () => true, isDeviceTrusted: () => true,
    childNews: { startReplay: () => ({ nextFrame: () => null, listedFrame: () => ({ type: 'children-listed', childIds: [] }) as never }) },
    onVaultHomeJoined: ({ homeId }) => { joinedHomes.push(homeId); },
  });
  const server = http.createServer();
  server.on('upgrade', (request, socket, head) => endpoint.acceptFeed(request, socket, head, HOME.deviceId));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  testContext.after(() => { endpoint.stop(); server.close(); });
  const linkAs = async (protocol: string): Promise<WebSocket> => {
    const feed = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, { headers: { [LINKED_HOME_HEADER]: HOME.homeId, [LINKED_HOME_PROTOCOL_HEADER]: protocol } });
    let frameCount = 0;
    feed.on('message', () => { frameCount += 1; });
    await waitFor(() => frameCount === 2, 'the feed started');
    return feed;
  };
  const olderFeed = await linkAs('23');
  assert.equal(endpoint.isVaultHomeConnected(HOME), false);
  olderFeed.close();
  await linkAs('24');
  await waitFor(() => endpoint.isVaultHomeConnected(HOME), 'the current home holds the vault');
  assert.deepEqual(joinedHomes, [HOME.homeId]);
});

test('a value typed on the machine while its old one moves is kept', async (testContext) => {
  const { atHome, onMachine, vault } = linkedVaults(testContext, { machineValues: { ONLY_HERE: 'old-value' } });
  const taking = testContext.mock.method(atHome.broker, 'takeValue', async () => {
    assert.equal(await onMachine.broker.updateAgeFileValue({ name: 'ONLY_HERE', value: 'new-value' }), null);
    return true;
  });
  const removal = testContext.mock.method(onMachine.broker, 'removeValueIfHolding');
  vault.homeJoined(HOME);
  await waitFor(() => removal.mock.callCount() === 1, 'the move reached its last step');
  assert.match(String(await removal.mock.calls[0].result), /changed/);
  assert.equal(taking.mock.callCount(), 1);
  assert.deepEqual(onMachine.world.valueByName, { ONLY_HERE: 'new-value' });
});
