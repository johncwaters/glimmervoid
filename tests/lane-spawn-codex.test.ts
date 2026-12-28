import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLaneSpawn } from '../server/lanes/lane-spawn.ts';
import type { SessionOptions } from '../session/sessions.ts';
import { laneAccountHomeFor } from '../session/core/agent-account-core.ts';
import { SESSION_REVIEW_REPORT_FILENAME, readSessionReviewer, reviewerExtraArgs } from '../server/review/core/session-review-core.ts';
import { createSessionReviewWiring } from '../server/review/session-review-wiring.ts';
import { REVIEW_OFFER_DISMISS_COOLDOWN_MS, computeReviewOffer, isVendorPlanLimited, parseDismissalMap } from '../public/review/review-offer-core.ts';

test('a Codex lane runs codex exec under a permission profile that hides the home folder and writes only its own folder, in a clean home, reading its prompt from a file in that folder', async () => {
  const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-codex-lane-'));
  const launched: SessionOptions[] = [];
  try {
    const spawn = createLaneSpawn({
      laneName: 'session-review', getSaneYoloUnreadablePaths: () => [],
      createSession: (options) => {
        launched.push(options);
        throw new Error('launch captured');
      },
    });
    await assert.rejects(spawn({ id: 'codex-lane', name: 'Codex lane', prompt: 'Judge the contestants.', cwd: laneDir, agent: 'codex', model: 'gpt-6.1-sol' }), /launch captured/);
    const [options] = launched;
    assert.ok(options);
    assert.equal(options.isCleanHome, true);
    assert.deepEqual(options.extraClaudeArgs, [
      'exec', '--skip-git-repo-check',
      '-c', 'default_permissions="glimmervoid_lane"',
      '-c', `permissions.glimmervoid_lane.filesystem={":root"="read",${JSON.stringify(os.homedir())}="none",${JSON.stringify(laneDir)}="write"}`,
      '-m', 'gpt-6.1-sol', 'Read lane-prompt.md in the current folder and follow its instructions.',
    ]);
    assert.equal(options.initialPrompt, null);
    assert.equal(fs.readFileSync(path.join(laneDir, 'lane-prompt.md'), 'utf8'), 'Judge the contestants.');
  } finally {
    fs.rmSync(laneDir, { recursive: true, force: true });
  }
});

test('a Claude Code lane runs under the account its lane names, else the Claude Code default, and a Codex lane keeps the machine login', async () => {
  const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-lane-account-'));
  const config = {
    agentAccounts: [
      { id: 'claude-team', agent: 'claude-code', label: 'Team', folder: '/accounts/team' },
      { id: 'claude-personal', agent: 'claude-code', label: 'Personal', folder: '/accounts/personal' },
    ],
    agentAccountDefaults: { 'claude-code': 'claude-personal' },
    laneAccounts: { 'task-title': 'claude-team', radar: null },
  };
  const launchedAccountsByLane = new Map<string, unknown>();
  const spawnOn = (lane: 'task-title' | 'packs' | 'radar', agent: string) => createLaneSpawn({
    laneName: lane, getSaneYoloUnreadablePaths: () => [],
    accountHomeFor: laneAccountHomeFor(() => config, lane),
    createSession: (options) => {
      launchedAccountsByLane.set(`${lane}:${agent}`, options.resolveAccountHome?.() ?? null);
      throw new Error('launch captured');
    },
  })({ id: `${lane}-lane`, name: lane, prompt: 'Title this.', cwd: laneDir, agent });
  try {
    for (const [lane, agent] of [['task-title', 'claude-code'], ['packs', 'claude-code'], ['radar', 'claude-code'], ['task-title', 'codex']] as const) {
      await assert.rejects(spawnOn(lane, agent), /launch captured/);
    }
    assert.deepEqual(launchedAccountsByLane.get('task-title:claude-code'), { kind: 'account', account: config.agentAccounts[0] });
    assert.deepEqual(launchedAccountsByLane.get('packs:claude-code'), { kind: 'account', account: config.agentAccounts[1] });
    assert.deepEqual(launchedAccountsByLane.get('radar:claude-code'), { kind: 'machine-login' });
    assert.equal(launchedAccountsByLane.get('task-title:codex'), null);
  } finally {
    fs.rmSync(laneDir, { recursive: true, force: true });
  }
});

test('an Antigravity lane runs in sandboxed accept-edits print mode reading its prompt from a file in the throwaway folder', async () => {
  const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-agy-lane-'));
  const launched: SessionOptions[] = [];
  try {
    const spawn = createLaneSpawn({
      laneName: 'session-review', getSaneYoloUnreadablePaths: () => [],
      createSession: (options) => {
        launched.push(options);
        throw new Error('launch captured');
      },
    });
    await assert.rejects(
      spawn({
        id: 'agy-lane', name: 'Antigravity lane', prompt: 'Review the diff.', cwd: laneDir,
        agent: 'antigravity', model: 'gemini-3-pro',
      }),
      /launch captured/,
    );
    const [options] = launched;
    assert.ok(options);
    assert.equal(options.isCleanHome, undefined);
    assert.equal(options.initialPrompt, null);
    assert.deepEqual(options.extraClaudeArgs, [
      '--sandbox', '--mode', 'accept-edits', '--disable-slash-commands', '--model', 'gemini-3-pro',
      '-p', 'Read lane-prompt.md in the current folder and follow its instructions.',
    ]);
    assert.equal(fs.readFileSync(path.join(laneDir, 'lane-prompt.md'), 'utf8'), 'Review the diff.');
  } finally {
    fs.rmSync(laneDir, { recursive: true, force: true });
  }
});

test('sessionReview.run honors an explicit antigravity override without leaking the configured claude model', async () => {
  const broadcasts: unknown[] = [];
  let spawnedAgent: string | null = null;
  let spawnedModel: string | null = 'unset';
  const wiring = createSessionReviewWiring({
    getSessionReviewConfig: () => ({ agent: 'claude-code', model: 'claude-opus-4-6' }),
    broadcastControl: (message) => { broadcasts.push(message); },
    logger: { warn: () => {} },
    spawnReviewer: async ({ cwd, reviewer }) => {
      spawnedAgent = reviewer.agent;
      spawnedModel = reviewer.model;
      fs.writeFileSync(path.join(cwd, SESSION_REVIEW_REPORT_FILENAME), 'VERDICT: APPROVE\n\nSTRUCTURED_FINDINGS:\n(none)\n\nOVERALL_SUMMARY:\nLooks good.\n', 'utf8');
    },
  });

  const outcome = await wiring.run(
    {
      id: 'session-override',
      name: 'auth-refactor',
      hasOwnWorktree: true,
      worktreeDir: '/tmp/wt',
      getDiff: async () => ({ patch: 'diff --git a/src/a.ts b/src/a.ts\n+export const ok = true;\n' }),
      worktreeLifecycle: { computeWorktreeSignature: async () => ({ sig: 'sig-1', ahead: '1' }) },
    },
    { agent: 'antigravity' },
  );

  assert.equal(spawnedAgent, 'antigravity');
  assert.equal(spawnedModel, null);
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.verdict, 'APPROVE');
  assert.deepEqual(reviewerExtraArgs('antigravity', ['/tmp/wt']), []);
  assert.deepEqual(readSessionReviewer({ agent: 'claude-code', model: 'claude-opus-4-6' }, { agent: 'codex' }), { agent: 'codex', model: null });
  assert.equal(broadcasts.length, 2);
});

test('cross-lab review offer heuristic excludes docs, lockfiles, own lab, limited accounts, and dismissed diffs', () => {
  const nowMs = 1_700_000_000_000;
  const candidates = [
    { agent: 'claude-code' as const, installed: true, signedIn: true, limited: false, hasOpenQuota: true },
    { agent: 'codex' as const, installed: true, signedIn: true, limited: false, hasOpenQuota: true },
    { agent: 'antigravity' as const, installed: true, signedIn: true, limited: false, hasOpenQuota: true },
  ];
  const files = [
    { path: 'src/auth/token.ts', added: 30, removed: 10 },
    { path: 'README.md', added: 120, removed: 0 },
    { path: 'package-lock.json', added: 400, removed: 100 },
    { path: 'docs/guide.ts', added: 80, removed: 0 },
  ];
  const offer = computeReviewOffer({
    sessionAgent: 'claude-code', state: 'COMPLETE', isWorktree: true, activeWorkMs: 90_000,
    files, reviewerResult: null, candidates, dismissal: null, nowMs,
  });
  assert.ok(offer);
  assert.equal(offer.agent, 'codex');
  assert.equal(offer.label, 'Review with Codex');
  assert.equal(offer.codeLines, 40);

  assert.equal(computeReviewOffer({
    sessionAgent: 'claude-code', state: 'COMPLETE', isWorktree: true, activeWorkMs: 90_000,
    files: [{ path: 'README.md', added: 200, removed: 0 }, { path: 'yarn.lock', added: 300, removed: 0 }],
    reviewerResult: null, candidates, dismissal: null, nowMs,
  }), null);

  assert.equal(computeReviewOffer({
    sessionAgent: 'claude-code', state: 'COMPLETE', isWorktree: true, activeWorkMs: 90_000,
    files, reviewerResult: null, candidates,
    dismissal: { dismissedUntilMs: nowMs + REVIEW_OFFER_DISMISS_COOLDOWN_MS, fingerprint: offer.fingerprint },
    nowMs,
  }), null);

  const fallbackAntigravity = computeReviewOffer({
    sessionAgent: 'claude-code', state: 'COMPLETE', isWorktree: true, activeWorkMs: 90_000,
    files, reviewerResult: null,
    candidates: [
      { agent: 'claude-code', installed: true, signedIn: true, limited: false },
      { agent: 'codex', installed: true, signedIn: true, limited: true },
      { agent: 'antigravity', installed: true, signedIn: true, limited: false, hasOpenQuota: true },
    ],
    dismissal: null, nowMs,
  });
  assert.equal(fallbackAntigravity?.agent, 'antigravity');
  assert.equal(fallbackAntigravity?.label, 'Review with Antigravity');

  assert.equal(isVendorPlanLimited({ fiveHour: { pct: 100, resetsAtMs: nowMs + 60_000 }, sevenDay: null }, nowMs), true);
  assert.equal(isVendorPlanLimited({ fiveHour: { pct: 100, resetsAtMs: nowMs - 1000 }, sevenDay: null }, nowMs), false);
  assert.equal(isVendorPlanLimited({ fiveHour: { pct: 100, resetsAtMs: nowMs + 60_000 }, sevenDay: null, buckets: [] }, nowMs), false);
  assert.deepEqual(parseDismissalMap({ ok: { dismissedUntilMs: nowMs, fingerprint: 'a:1:0' }, bad: { dismissedUntilMs: 'x' } }), { ok: { dismissedUntilMs: nowMs, fingerprint: 'a:1:0' } });
});
