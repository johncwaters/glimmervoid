import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { isShrunk, resolvePaintedCards } from '../public/board-session/agent-card-core.ts';
import type { AgentCardCoreModel } from '../public/board-session/agent-card-core.ts';
import { wirePathOf } from '../public/board-session/agent-card-place-core.ts';
import { classifyWaitsOutgoingMessage } from '../public/board-session/agent-waits-core.ts';

const idleBranch: AgentCardCoreModel = {
  sessionId: 'b1',
  name: 'Branch A',
  agentId: 'claude-code',
  isMain: false,
  repoLabel: null,
  isBranch: true,
  boxIds: ['box-1'],
  phase: 'quiet',
  beat: null,
  digest: null,
  misfit: null,
  failure: null,
  canPickAgent: false,
  isAsking: false,
  isOpened: false,
};

test('a working branch keeps its whole card', () => {
  assert.equal(isShrunk({ ...idleBranch, phase: 'working' }), false);
});

test('an idle branch holding a sign-in or limit card keeps its whole card', () => {
  assert.equal(isShrunk({ ...idleBranch, isAsking: true }), false);
});

test('a branch whose box is not on the map gets no card', () => {
  assert.deepEqual(resolvePaintedCards([idleBranch], () => null), []);
});

test('a branch whose first box left the map takes its card to its next box', () => {
  const boxBounds = { x: 100, y: 120, width: 160, height: 80 };
  const painted = resolvePaintedCards([{ ...idleBranch, boxIds: ['missing', 'box-1'] }], (boxId) => (boxId === 'box-1' ? boxBounds : null));
  assert.deepEqual(painted.map((card) => card.boxRect), [boxBounds]);
});

test('a branch wire starts at the middle of the box edge facing its card', () => {
  const box = { x: 200, y: 200, width: 140, height: 60 };
  assert.ok(wirePathOf(box, { x: 400, y: 200, width: 250, height: 100 }, 'right').startsWith('M340 230'));
  assert.ok(wirePathOf(box, { x: 200, y: 310, width: 250, height: 100 }, 'below').startsWith('M270 260'));
});

test('a permission decision from a card reaches its action', () => {
  assert.deepEqual(
    classifyWaitsOutgoingMessage({ type: 'decide-approval', id: 's1', approvalRequestId: 'r1', decision: 'allow' }),
    { kind: 'decide-approval', input: { id: 's1', approvalRequestId: 'r1', decision: 'allow' } },
  );
});
