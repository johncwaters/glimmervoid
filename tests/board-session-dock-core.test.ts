import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  claimPendingSends,
  computeSessionTurnAttribution,
  createInitialQueueState,
  enqueuePendingSend,
  markPendingSendDispatched,
  markPendingSendOutcome,
  reconcileOutboxEcho,
  settleDockPendingSend,
} from '../public/board-session/dock-core.ts';
import type { PendingSend } from '../public/board-session/dock-core.ts';

function heldEntry(entryId: string, text: string) {
  return { entryId, text, attachments: [], state: 'held' as const, failure: null, shouldOpenTerminal: false, origin: 'operator' as const };
}

test('Show on board never takes a reply to a board change made after a newer start', () => {
  const attribution = computeSessionTurnAttribution(
    [{ id: 't1', openedAt: 100 }],
    [{ at: 90, isRelayNews: false }, { at: 200, isRelayNews: false }],
    [{ at: 250, boardId: 'board-1' }],
    'board-1',
  );
  assert.equal(attribution.boardChangeByTurnId.has('t1'), false);
});

test('two identical sends each wait for an outbox echo of their own', () => {
  const pendingSends: PendingSend[] = [
    { id: 1, text: 'hello', entryIdsAtDispatch: new Set(['old-1']), isClaimed: false, isAwaitingOutboxEcho: false },
    { id: 2, text: 'hello', entryIdsAtDispatch: new Set(['old-1']), isClaimed: false, isAwaitingOutboxEcho: false },
  ];
  const claimed = claimPendingSends(pendingSends, [heldEntry('old-1', 'hello'), heldEntry('new-1', 'hello')]);
  assert.deepEqual(claimed.map((pending) => pending.isClaimed), [true, false]);
});

test('a sent message stays in the queue until its outbox echo arrives', () => {
  const enqueued = enqueuePendingSend(createInitialQueueState(), 'ship it');
  let state = markPendingSendDispatched(enqueued.state, enqueued.pendingId, []);
  state = markPendingSendOutcome(state, enqueued.pendingId, null);
  state = settleDockPendingSend(state, enqueued.pendingId);
  assert.equal(state.pendingSends.length, 1);
  assert.equal(reconcileOutboxEcho(state, [heldEntry('e1', 'ship it')]).pendingSends.length, 0);
});
