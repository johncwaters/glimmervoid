import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Socket } from 'node:net';
import path from 'node:path';

import { LINK_BACK_MIN_PROTOCOL } from '../shared/contracts/machine-link-back.ts';
import type { ListedMachine } from '../shared/contracts/machines.ts';
import { bootLinkedPair, restartHomeBackend, stopLinkedPair } from './helpers/linked-pair.ts';
import { LINK_DEADLINE_MS } from './helpers/machine-frames.ts';
import { editConfig, linkFakeMachine, listMachines, mintPairingLink, pairingsOf, remoteUrl, runMachine, startDesktopProcess, stopDesktopProcess } from './helpers/machine-pair.ts';
import type { LinkedPair, Machine } from './helpers/machine-pair.ts';
import { waitFor } from './helpers/wait-for.ts';

const booted: { pair: LinkedPair | null } = { pair: null };

test.before(async () => { booted.pair = await bootLinkedPair(new Set<Socket>(), { havePublicAddress: true }); });
test.after(async () => { if (booted.pair !== null) await stopLinkedPair(booted.pair); });

function linkedPair(): LinkedPair {
  if (booted.pair === null) throw new Error('the two machines were never booted');
  return booted.pair;
}

async function waitForOnlyMachine(testContext: TestContext, viewer: Machine, label: string): Promise<ListedMachine> {
  let machines: ListedMachine[] = [];
  await waitFor(async () => {
    machines = await listMachines(testContext, viewer);
    return machines.length === 1 && machines[0].state === 'connected';
  }, label, LINK_DEADLINE_MS);
  return machines[0];
}

async function addMachine(testContext: TestContext, adder: Machine, name: string, added: Machine, ...options: string[]): Promise<string> {
  const outcome = await runMachine(testContext, adder, 'add', name, remoteUrl(added), mintPairingLink(added), ...options);
  assert.equal(outcome.exitCode, 0, outcome.output);
  return outcome.output;
}

async function removeEveryMachine(testContext: TestContext): Promise<void> {
  const { home, desktop } = linkedPair();
  for (const machine of [home, desktop]) {
    for (const { entry } of await listMachines(testContext, machine)) assert.equal((await runMachine(testContext, machine, 'remove', entry.name)).exitCode, 0);
  }
}

const activeDevicesOf = (machine: Machine) => pairingsOf(machine).listDevices().filter(({ revokedAt }) => revokedAt === null);

const linkBackRecordsOf = (machine: Machine): unknown => JSON.parse(fs.readFileSync(path.join(machine.folder, 'machine-link-backs.json'), 'utf8'));

test('one add links both machines, and the machine linked back keeps the vault of the one that linked first', async (testContext) => {
  const pair = linkedPair();
  const { home, desktop } = pair;
  const output = await addMachine(testContext, home, 'desk', desktop);
  assert.match(output, /desk is linked back to this machine/);
  assert.equal((await waitForOnlyMachine(testContext, home, 'home follows the desktop')).entry.name, 'desk');
  const linkBack = await waitForOnlyMachine(testContext, desktop, 'the desktop follows home');
  assert.equal(linkBack.entry.url, remoteUrl(home));
  assert.deepEqual(linkBack.sessions.map(({ name }) => name), ['laptop-notes']);

  await stopDesktopProcess(pair.desktopProcess);
  const vaultHomePath = path.join(desktop.folder, 'vault-home.json');
  fs.rmSync(vaultHomePath);
  pair.desktopProcess = await startDesktopProcess(desktop);
  await waitFor(() => fs.existsSync(vaultHomePath), 'after a restart the desktop still takes home as its vault', LINK_DEADLINE_MS);
  assert.equal(fs.existsSync(path.join(home.folder, 'vault-home.json')), false, 'the machine that linked first keeps its own vault');
  await removeEveryMachine(testContext);
});

test('--one-way gives the other machine no access, and adding from there later keeps the first machine as the vault', async (testContext) => {
  const { home, desktop } = linkedPair();
  const devicesBefore = activeDevicesOf(home).length;
  const output = await addMachine(testContext, home, 'desk', desktop, '--one-way');
  assert.doesNotMatch(output, /link(ed)? back/);
  assert.deepEqual(await listMachines(testContext, desktop), []);
  assert.equal(activeDevicesOf(home).length, devicesBefore);

  assert.match(await addMachine(testContext, desktop, 'laptop', home), /laptop is linked back/);
  assert.equal((await listMachines(testContext, home)).length, 1, 'the machine already linked is not added twice');
  assert.deepEqual(linkBackRecordsOf(desktop), { laptop: { isLinkBack: true, grantedDeviceId: null } });
  await removeEveryMachine(testContext);
  assert.deepEqual(linkBackRecordsOf(desktop), {});
});

test('the machine that linked first is known when it used another address, when its pairing ended, and when the second add is one way', async (testContext) => {
  const { home, desktop } = linkedPair();
  const isLinkBackOnDesktop = () => Object.values(linkBackRecordsOf(desktop) as Record<string, { isLinkBack: boolean }>).map(({ isLinkBack }) => isLinkBack);
  const aliasUrl = remoteUrl(desktop).replace('127.0.0.1', 'localhost');
  const added = await runMachine(testContext, home, 'add', 'desk', aliasUrl, mintPairingLink(desktop), '--one-way');
  assert.equal(added.exitCode, 0, added.output);

  await addMachine(testContext, desktop, 'laptop', home, '--one-way');
  assert.deepEqual(isLinkBackOnDesktop(), [true], 'a one-way add still learns who linked first');
  assert.equal((await runMachine(testContext, desktop, 'remove', 'laptop')).exitCode, 0);

  await addMachine(testContext, desktop, 'laptop', home);
  assert.deepEqual((await listMachines(testContext, home)).map(({ entry }) => entry.url), [aliasUrl], 'one machine under two addresses is listed once');
  assert.deepEqual(isLinkBackOnDesktop(), [true]);
  assert.equal((await runMachine(testContext, desktop, 'remove', 'laptop')).exitCode, 0);

  for (const { id } of activeDevicesOf(desktop)) assert.ok(pairingsOf(desktop).revokeDevice(id).ok);
  assert.match(await addMachine(testContext, desktop, 'laptop', home), /laptop is linked back/);
  await waitForOnlyMachine(testContext, home, 'the ended pairing of the first machine works again');
  assert.deepEqual(isLinkBackOnDesktop(), [true]);
  await removeEveryMachine(testContext);
});

test('a machine that redeems the offer and then says otherwise, or nothing, keeps no access', async (testContext) => {
  const { home } = linkedPair();
  const devicesBefore = activeDevicesOf(home).length;
  const replies: Record<string, object> = { refused: { isLinked: false, isFirstLinker: false, problem: 'its disk is full' }, garbled: { ok: 'maybe' } };
  for (const [name, reply] of Object.entries(replies)) {
    let pairingStatus = 0;
    const fakeMachine = await linkFakeMachine(testContext, home, name, [], {
      answerLinkBack: async (offeredLink) => {
        pairingStatus = (await fetch(offeredLink, { redirect: 'manual' })).status;
        return reply;
      },
    });
    assert.ok(fakeMachine.url);
    assert.equal(pairingStatus, 303, 'the offer was redeemed');
    assert.equal(activeDevicesOf(home).length, devicesBefore, `${name}: its access is withdrawn`);
  }
});

test('an offer nobody redeemed stops working when the machine is removed', async (testContext) => {
  const { home } = linkedPair();
  let pairingLink = '';
  await linkFakeMachine(testContext, home, 'hoarder', [], {
    answerLinkBack: async (offeredLink) => {
      pairingLink = offeredLink;
      return { isLinked: true, isFirstLinker: false, problem: null };
    },
  });
  const devicesBefore = activeDevicesOf(home).length;
  assert.equal((await runMachine(testContext, home, 'remove', 'hoarder')).exitCode, 0);
  assert.notEqual((await fetch(pairingLink, { redirect: 'manual' })).status, 303, 'the offered link no longer pairs');
  assert.equal(activeDevicesOf(home).length, devicesBefore);
});

test('removing a machine ends the access its link back had, and adding it again renews that link', async (testContext) => {
  const pair = linkedPair();
  const { home, desktop } = pair;
  const devicesBefore = activeDevicesOf(home).length;
  await addMachine(testContext, home, 'desk', desktop);
  await waitForOnlyMachine(testContext, desktop, 'the desktop follows home');
  assert.equal(activeDevicesOf(home).length, devicesBefore + 1);
  assert.equal((await runMachine(testContext, home, 'remove', 'desk')).exitCode, 0);
  assert.equal(activeDevicesOf(home).length, devicesBefore);

  assert.match(await addMachine(testContext, home, 'desk', desktop), /desk is linked back/);
  await waitForOnlyMachine(testContext, desktop, 'the same entry on the desktop works again');
  assert.equal(activeDevicesOf(home).length, devicesBefore + 1);

  await restartHomeBackend(pair, { whileStopped: () => editConfig(home, (config) => { config.machines = []; }) });
  assert.equal(activeDevicesOf(home).length, devicesBefore, 'an entry deleted while the server was stopped loses its access at the next start');
  assert.deepEqual(linkBackRecordsOf(home), {});
  await removeEveryMachine(testContext);
});

test('a machine too old to link back is still added, with the reason', async (testContext) => {
  const { home } = linkedPair();
  const fakeMachine = await linkFakeMachine(testContext, home, 'old', [], { protocol: LINK_BACK_MIN_PROTOCOL - 1 });
  assert.equal((await runMachine(testContext, home, 'remove', 'old')).exitCode, 0);
  const added = await runMachine(testContext, home, 'add', 'old', fakeMachine.url, `${fakeMachine.url}/pair/token`);
  assert.equal(added.exitCode, 0, added.output);
  assert.match(added.output, /old has no link back to this machine: it runs an older Glimmervoid.*run glimmervoid pair here, then glimmervoid machine add there/);
});
