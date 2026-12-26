import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Socket } from 'node:net';

import { bootLinkedPair, stopLinkedPair } from './helpers/linked-pair.ts';
import { linkFakeMachine, listMachines, mintPairingLink, remoteUrl, runMachine } from './helpers/machine-pair.ts';
import type { LinkedPair } from './helpers/machine-pair.ts';
import { registerMachinePowerTests } from './helpers/machine-power-cases.ts';
import { waitFor } from './helpers/wait-for.ts';

const QUICK_RETURN_DEADLINE_MS = 17_000;

const remoteSockets = new Set<Socket>();
const booted: { pair: LinkedPair | null } = { pair: null };

function linkedPair(): LinkedPair {
  return booted.pair ?? assert.fail('the two machines were never booted');
}

test.before(async () => { booted.pair = await bootLinkedPair(remoteSockets); });
test.after(async () => { if (booted.pair !== null) await stopLinkedPair(booted.pair); });

test('a machine links before its power is tested', async (testContext) => {
  const { home, desktop } = linkedPair();
  const added = await runMachine(testContext, home, 'add', 'Desk Top', remoteUrl(desktop), mintPairingLink(desktop));
  assert.equal(added.exitCode, 0, added.output);
});

test('a machine is dialled every 2 seconds while it is down, and also when its proxy or the machine itself refuses on the way back', async (testContext) => {
  const { home } = linkedPair();
  const answersWhileAway = [503, 503, 503, 503, 401, 404];
  let isAway = false;
  const { dropFeed } = await linkFakeMachine(testContext, home, 'restarter', [], { infoStatus: () => (isAway ? answersWhileAway.shift() : undefined) ?? 200 });
  isAway = true;
  dropFeed();
  const isBack = async () => answersWhileAway.length === 0 && (await listMachines(testContext, home)).some(({ entry, state }) => entry.name === 'restarter' && state === 'connected');
  await waitFor(isBack, 'the machine is linked again', QUICK_RETURN_DEADLINE_MS);
});

registerMachinePowerTests(linkedPair);
