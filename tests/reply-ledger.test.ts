import test from 'node:test';
import assert from 'node:assert/strict';

import type { ControlSocket } from '../server/backend/backend-websockets.ts';
import { createReplyLedger } from '../server/control/reply-ledger.ts';

const KEEP_MS = 120_000;
const MUTATION = { canRunTwice: false };
const READ = { canRunTwice: true };

function openControlSocket(): ControlSocket {
  return { readyState: 1, send: () => undefined } as unknown as ControlSocket;
}

function ledgerOnTestClocks(maxEntries = 512) {
  let monotonicMs = 1_000;
  const ledger = createReplyLedger({ monotonicNowMs: () => monotonicMs, keepMs: KEEP_MS, maxEntries });
  const pass = (elapsedMs: number) => {
    monotonicMs += elapsedMs;
  };
  return { ledger, pass };
}

function answer(socket: ControlSocket, requestId: string): void {
  socket.send(JSON.stringify({ type: 'answer', requestId }));
}

test('a late original stays refused after the wall clock steps forward past the keep window', (testContext) => {
  testContext.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { ledger, pass } = ledgerOnTestClocks();
  const droppedSocket = openControlSocket();
  ledger.watch(droppedSocket);
  const newerSocket = openControlSocket();
  ledger.watch(newerSocket);
  pass(60_000);
  assert.equal(ledger.admit('send-chat', newerSocket, { ...MUTATION, madeAgoMs: 0 }), 'run');
  answer(newerSocket, 'send-chat');
  testContext.mock.timers.setTime(Date.now() + 10 * 60_000);
  assert.equal(ledger.admit('send-chat', droppedSocket, { ...MUTATION, madeAgoMs: null }), 'late-original');
});

test('reads take no record, so they cannot trim out a mutation whose late original then runs twice', () => {
  const { ledger, pass } = ledgerOnTestClocks(4);
  const droppedSocket = openControlSocket();
  ledger.watch(droppedSocket);
  const newerSocket = openControlSocket();
  ledger.watch(newerSocket);
  pass(60_000);
  assert.equal(ledger.admit('send-chat', newerSocket, { ...MUTATION, madeAgoMs: 0 }), 'run');
  answer(newerSocket, 'send-chat');
  for (let readNumber = 0; readNumber < 4; readNumber += 1) {
    assert.equal(ledger.admit(`read-${readNumber}`, newerSocket, { ...READ, madeAgoMs: null }), 'run');
    answer(newerSocket, `read-${readNumber}`);
  }
  assert.equal(ledger.admit('send-chat', droppedSocket, { ...MUTATION, madeAgoMs: null }), 'late-original');
});

test('a failed handler forgets only its own request, so an unseen resend of another still runs', () => {
  const { ledger, pass } = ledgerOnTestClocks();
  const droppedSocket = openControlSocket();
  ledger.watch(droppedSocket);
  pass(60_000);
  assert.equal(ledger.admit('failing-save', droppedSocket, { ...MUTATION, madeAgoMs: null }), 'run');
  ledger.release('failing-save');
  pass(1_000);
  const newerSocket = openControlSocket();
  ledger.watch(newerSocket);
  assert.equal(ledger.admit('never-arrived', newerSocket, { ...MUTATION, madeAgoMs: 10_000 }), 'run');
  assert.equal(ledger.admit('failing-save', newerSocket, { ...MUTATION, madeAgoMs: 2_000 }), 'forgotten');
});
