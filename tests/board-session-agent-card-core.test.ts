import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePaintedCards } from '../public/board-session/agent-card-core.ts';
import type { AgentCardCoreModel } from '../public/board-session/agent-card-core.ts';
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

test('a branch whose box is not on the map gets no card', () => {
  assert.deepEqual(resolvePaintedCards([idleBranch], () => null), []);
});

test('a branch whose first box left the map takes its card to its next box', () => {
  const boxBounds = { x: 100, y: 120, width: 160, height: 80 };
  const painted = resolvePaintedCards([{ ...idleBranch, boxIds: ['missing', 'box-1'] }], (boxId) => (boxId === 'box-1' ? boxBounds : null));
  assert.deepEqual(painted.map((card) => card.boxRect), [boxBounds]);
});

test('a permission decision from a card reaches its action', () => {
  assert.deepEqual(
    classifyWaitsOutgoingMessage({ type: 'decide-approval', id: 's1', approvalRequestId: 'r1', decision: 'allow' }),
    { kind: 'decide-approval', input: { id: 's1', approvalRequestId: 'r1', decision: 'allow' } },
  );
});
