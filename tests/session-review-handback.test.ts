import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { createSessionReviewWiring } from '../server/review/session-review-wiring.ts';
import { Session } from '../session/sessions.ts';
import type { ReviewHandback } from '../shared/contracts/session-review.ts';
import { connectControl, controlDeps, createControlServer } from './helpers/control-harness.ts';
import { capturingPty, exitablePty } from './helpers/fake-pty.ts';

const SESSION_ID = 'session-1';
const REPORT = [
  'VERDICT: REQUEST CHANGES',
  'STRUCTURED_FINDINGS:',
  '- file: src/a.ts | line: 3 | severity: HIGH | reviewer: codex | body: The guard is inverted.',
  '- file: README.md | line: general | severity: LOW | reviewer: codex | body: Typo in the title.',
  'OVERALL_SUMMARY:',
  'One real bug and a typo.',
  'GAPS:',
  '- none',
].join('\n');

interface ActionReply { type: string; requestId?: string; ok?: boolean; error?: string | null }

async function reviewedServer(session: Session) {
  const handbackStatuses: ReviewHandback['status'][] = [];
  const statusWaiters = new Map<ReviewHandback['status'], () => void>();
  const wiring = createSessionReviewWiring({
    spawnReviewer: async ({ cwd }) => { await fs.writeFile(path.join(cwd, 'session-review.md'), REPORT, 'utf8'); },
    getSessionReviewConfig: () => ({ agent: 'codex' }),
    broadcastControl: (message) => {
      if (message.type !== 'session-review-handback') return;
      const { status } = message.handback as ReviewHandback;
      handbackStatuses.push(status);
      statusWaiters.get(status)?.();
    },
    logger: { warn: () => {} },
  });
  const review = await wiring.run({
    id: SESSION_ID,
    name: 'Fix the guard',
    hasOwnWorktree: true,
    worktreeDir: '/tmp/handback-worktree',
    getDiff: async () => ({ patch: 'diff --git a/src/a.ts b/src/a.ts\n+changed\n' }),
    worktreeLifecycle: { computeWorktreeSignature: async () => ({ sig: 'tree-1' }) },
  });
  assert.equal(review.status, 'done', review.error ?? '');
  const server = createControlServer(controlDeps({ projects: [] }, { sessions: new Map([[SESSION_ID, session]]), sessionReview: wiring }));
  const connection = connectControl<ActionReply>(server);
  function sendFindings(requestId: string, startedAt: number): ActionReply | undefined {
    connection.send({ type: 'send-session-review', id: SESSION_ID, startedAt, requestId });
    return connection.sent.find((frame) => frame.type === 'session-action-result' && frame.requestId === requestId);
  }
  function handbackOf(status: ReviewHandback['status']): Promise<void> {
    if (handbackStatuses.includes(status)) return Promise.resolve();
    return new Promise((resolve) => { statusWaiters.set(status, resolve); });
  }
  return { review, sendFindings, handbackOf, handbackStatuses };
}

test('Send in Changes pastes the reviewer findings into a ready agent and submits them, and refuses a review the operator was not shown', async () => {
  const writes: string[] = [];
  const session = new Session({
    id: SESSION_ID, name: 'Fix the guard', path: process.cwd(), agent: 'claude-code',
    spawnCommand: { path: process.execPath, kind: 'exe' },
    ptySpawn: () => capturingPty(writes),
  });
  try {
    await session.start();
    session.transition('first_output');
    const { review, sendFindings, handbackOf } = await reviewedServer(session);

    const stale = sendFindings('stale', review.startedAt - 1);
    assert.equal(stale?.ok, false);
    assert.equal(stale?.error, 'A newer review replaced the one shown, so nothing was sent. Read the new findings first.');
    assert.deepEqual(writes, []);

    assert.equal(sendFindings('send', review.startedAt)?.ok, true);
    await handbackOf('sent');
    const typed = writes.join('');
    assert.match(typed, /REQUEST CHANGES, 2 findings/);
    assert.match(typed, /Summary: One real bug and a typo\./);
    assert.match(typed, /1\. HIGH src\/a\.ts:3\nThe guard is inverted\./);
    assert.match(typed, /2\. LOW README\.md\nTypo in the title\./);
    assert.ok(typed.includes('\r'), 'the pasted findings were never submitted');
  } finally {
    session.destroy();
  }
});

test('findings queued for an agent that exits before it can take them are reported dropped, never sent', async () => {
  const pty = exitablePty();
  const session = new Session({
    id: SESSION_ID, name: 'Fix the guard', path: process.cwd(), agent: 'claude-code',
    spawnCommand: { path: process.execPath, kind: 'exe' },
    ptySpawn: () => pty,
  });
  try {
    await session.start();
    const { review, sendFindings, handbackOf, handbackStatuses } = await reviewedServer(session);
    assert.equal(sendFindings('send', review.startedAt)?.ok, true);
    pty.fireExit(1);
    await handbackOf('dropped');
    assert.deepEqual(handbackStatuses, ['queued', 'dropped']);
  } finally {
    session.destroy();
  }
});
