import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Socket } from 'node:net';

import { bootLinkedPair, stopLinkedPair } from './helpers/linked-pair.ts';
import { mintPairingLink, remoteUrl, runMachine } from './helpers/machine-pair.ts';
import type { LinkedPair } from './helpers/machine-pair.ts';
import { registerMachinePowerTests } from './helpers/machine-power-cases.ts';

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

registerMachinePowerTests(linkedPair);
