import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyPartsChanged,
  applySessionRebuilt,
  claimPendingSends,
  computeSessionTurnAttribution,
  createInitialLogState,
  groupMentionChoices,
  createInitialQueueState,
  enqueuePendingSend,
  markPendingSendDispatched,
  markPendingSendOutcome,
  reconcileOutboxEcho,
  settleDockPendingSend,
  shownTextOfTurn,
} from '../public/board-session/dock-core.ts';
import type { PendingSend } from '../public/board-session/dock-core.ts';

const mainSpeaker = { sessionId: 'main', name: 'Main', agentId: 'claude', branch: null };

function heldEntry(entryId: string, text: string) {
  return { entryId, text, attachments: [], state: 'held' as const, failure: null, shouldOpenTerminal: false, origin: 'operator' as const };
}

test('Show on board takes a reply to its latest board change, never one made after a newer prompt', () => {
  const attribution = computeSessionTurnAttribution(
    [{ id: 't1', openedAt: 100 }, { id: 't2', openedAt: 300 }],
    [{ at: 90, isRelayNews: false }, { at: 200, isRelayNews: false }, { at: 290, isRelayNews: false }],
    [{ at: 120, boardId: 'board-1' }, { at: 150, boardId: 'board-1' }, { at: 250, boardId: 'board-1' }, { at: 350, boardId: 'board-other' }],
    'board-1',
  );
  assert.equal(attribution.boardChangeByTurnId.get('t1')?.at, 150);
  assert.equal(attribution.boardChangeByTurnId.has('t2'), false);
});

test('the log shows no reply row for a branch turn or a turn started by branch news without a chat line', () => {
  const finishedTurn = { isOver: true, segments: [{ kind: 'text' as const, text: 'Final answer.' }] };
  assert.equal(shownTextOfTurn(finishedTurn, true, null, false), null);
  assert.equal(shownTextOfTurn(finishedTurn, false, null, true), null);
  const attribution = computeSessionTurnAttribution([{ id: 't1', openedAt: 300 }], [{ at: 290, isRelayNews: true }], [], null);
  assert.deepEqual([...attribution.branchNewsTurnIds], ['t1']);
});

test('the @ picker starts a new repo heading only where the repo changes', () => {
  const grouped = groupMentionChoices([
    { boxId: 'b1', title: 'alpha', repoName: 'repo-a' },
    { boxId: 'b2', title: 'beta', repoName: 'repo-a' },
    { boxId: 'b3', title: 'gamma', repoName: 'repo-b' },
  ]);
  assert.deepEqual(grouped.map((item) => item.showGroupLabel), [true, false, true]);
});

test('two identical sends each wait for an outbox echo of their own', () => {
  const pendingSends: PendingSend[] = [
    { id: 1, text: 'hello', entryIdsAtDispatch: new Set(['old-1']), isClaimed: false, isAwaitingOutboxEcho: false },
    { id: 2, text: 'hello', entryIdsAtDispatch: new Set(['old-1']), isClaimed: false, isAwaitingOutboxEcho: false },
  ];
  const claimed = claimPendingSends(pendingSends, [heldEntry('old-1', 'hello'), heldEntry('new-1', 'hello')]);
  assert.deepEqual(claimed.map((pending) => pending.isClaimed), [true, false]);
});

test('a log row whose part turns into one the log does not show leaves the log', () => {
  const first = applyPartsChanged(createInitialLogState(mainSpeaker), 'main', [{ kind: 'prompt', id: 'p1', text: 'first', at: 10, attachments: [], isBoardAnswer: false }], [], true);
  const replaced = applyPartsChanged(first.state, 'main', [{ kind: 'system-line', id: 'p1', label: 'replaced', at: 10, isRelayNews: false }], [], true);
  assert.deepEqual(replaced.state.partEntries, []);
});

test('a log row the chat feed trimmed leaves the log and its prompt counts as not shown', () => {
  const first = applyPartsChanged(createInitialLogState(mainSpeaker), 'main', [{ kind: 'prompt', id: 'p1', text: 'first', at: 10, attachments: [], isBoardAnswer: false }], [], true);
  const trimmed = applyPartsChanged(first.state, 'main', [], ['p1'], true);
  assert.deepEqual(trimmed.state.partEntries, []);
  assert.equal(trimmed.state.shownPromptPartIds.has('p1'), false);
});

test('only a new operator prompt takes a queued message off the queue, once', () => {
  const prompt = { kind: 'prompt' as const, id: 'p1', text: 'first', at: 10, attachments: [], isBoardAnswer: false };
  const first = applyPartsChanged(createInitialLogState(mainSpeaker), 'main', [prompt, { ...prompt, id: 'p2', isBoardAnswer: true }], [], true);
  assert.equal(first.newLivePromptCount, 1);
  assert.equal(applyPartsChanged(first.state, 'main', [prompt], [], true).newLivePromptCount, 0);
});

test('a rebuilt log keeps its progress answers and counts its prompts as shown', () => {
  const rebuilt = applySessionRebuilt(
    createInitialLogState(mainSpeaker),
    'main',
    [{ kind: 'prompt', id: 'p3', text: 'rebuilt', at: 40, attachments: [], isBoardAnswer: false }],
    [],
    [{ sessionId: 'main', askedAt: 50, question: 'status?', answer: 'working' }],
  );
  assert.equal(rebuilt.shownPromptPartIds.has('p3'), true);
  assert.equal(rebuilt.progressAnswers.length, 1);
});

test('a sent message stays in the queue until its outbox echo arrives', () => {
  const enqueued = enqueuePendingSend(createInitialQueueState(), 'ship it');
  let state = markPendingSendDispatched(enqueued.state, enqueued.pendingId, []);
  state = markPendingSendOutcome(state, enqueued.pendingId, null);
  state = settleDockPendingSend(state, enqueued.pendingId);
  assert.equal(state.pendingSends.length, 1);
  assert.equal(reconcileOutboxEcho(state, [heldEntry('e1', 'ship it')]).pendingSends.length, 0);
});
