import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileAsync } from '../server/child-process-safe.ts';
import { createRepoCache } from '../server/git/repo-cache.ts';
import { createGitWorkspace } from '../server/git/git-workspace.ts';
import type { CommandResult } from '../server/git/repo-cache.ts';
import { createWorkflowSpawn } from '../server/workflows-wiring.ts';
import { trustedGuardedCommitGit } from '../server/github/my-prs-wiring.ts';
import type { createGuardedPrStaging } from '../server/github/my-prs-wiring.ts';
import { WORKFLOW_WRITE_CHECKOUT_DIRNAME, workflowWriteBranch } from '../server/core/workflows-core.ts';
import type { WorkflowPr } from '../shared/contracts/workflows.ts';

const GIT_IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
const PLAN_REPO = 'Acme/goals';
const RULE = { id: 'team-plan', name: 'Team plan' };

async function git(args: string[], cwd: string, env: Record<string, string> = {}): Promise<string> {
  const { stdout } = await execFileAsync('git', [...GIT_IDENTITY, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  return stdout.trim();
}

async function tryGit(args: string[], cwd: string, env: Record<string, string> = {}): Promise<CommandResult> {
  try {
    return { ok: true, out: await git(args, cwd, env), err: '' };
  } catch (error) {
    return { ok: false, out: '', err: error instanceof Error ? error.message : String(error) };
  }
}

async function planOrigin(root: string): Promise<string> {
  const originDir = path.join(root, 'goals.git');
  const sourceDir = path.join(root, 'goals-source');
  await git(['init', '--bare', '--initial-branch=main', originDir], root);
  await git(['config', 'uploadpack.allowFilter', 'true'], originDir);
  await git(['config', 'uploadpack.allowAnySHA1InWant', 'true'], originDir);
  await git(['init', '--initial-branch=main', sourceDir], root);
  await fs.mkdir(path.join(sourceDir, 'goals', 'team'), { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'goals', 'team', 'plan.md'), '# Plan\n');
  await fs.writeFile(path.join(sourceDir, 'README.md'), 'goals\n');
  await git(['add', '-A'], sourceDir);
  await git(['commit', '-m', 'seed'], sourceDir);
  await git(['push', originDir, 'main'], sourceDir);
  return originDir;
}

function mergedPr(number: number): WorkflowPr {
  return {
    repo: 'Acme/app', number, title: `Change ${number}`, url: `https://github.com/Acme/app/pull/${number}`, author: 'teammate',
    state: 'MERGED', createdAt: '', mergedAt: '', isDraft: false, isCrossRepository: false, baseRefName: 'main', headRefName: `change-${number}`,
    headRefOid: 'a'.repeat(40), labels: [], commentCount: 0, reviewRequests: [], checksState: null, reviewDecision: null,
  };
}

function writeHarness(root: string, originDir: string, editPlan: (targetPath: string, prNumber: number) => Promise<void>, earlyExit: string | null = null) {
  const openedPrs: { repo: string; head: string; base: string; title: string }[] = [];
  const notices: string[] = [];
  const warnings: string[] = [];
  const staging: Pick<ReturnType<typeof createGuardedPrStaging>, 'stageCheckout' | 'runSession'> = {
    stageCheckout: async (_pr, workDir) => {
      await fs.mkdir(path.join(workDir, 'repo'), { recursive: true });
      return { projectPath: workDir, baseSha: 'b'.repeat(40) };
    },
    runSession: async ({ workDir }) => {
      const prompt = await fs.readFile(path.join(workDir, 'workflow-prompt.md'), 'utf8');
      const prNumber = Number(/Acme\/app#(\d+)/.exec(prompt)?.[1]);
      await editPlan(path.join(workDir, WORKFLOW_WRITE_CHECKOUT_DIRNAME), prNumber);
      return { outcome: 'finished', earlyExit };
    },
  };
  const spawn = createWorkflowSpawn({
    staging, workRoot: path.join(root, 'work'),
    repoCache: createRepoCache({ rootDir: path.join(root, 'cache'), remoteUrlFor: () => `file://${originDir}` }),
    mergeProbe: createGitWorkspace({}),
    github: { openPr: async ({ repo, head, base, title }) => { openedPrs.push({ repo, head, base, title }); return { ok: true, err: '' }; } },
    commitGit: trustedGuardedCommitGit(async (args, cwd, _signal, env = {}) => tryGit(args.map((arg) => (arg === `https://github.com/${PLAN_REPO}.git` ? originDir : arg)), cwd, env)),
    notify: ({ message }) => { notices.push(message); },
    log: { log: () => {}, warn: (message: string) => { warnings.push(message); } },
  });
  const run = (prNumber: number) => spawn({
    rule: RULE,
    action: { type: 'spawn', promptTemplate: 'Update the team plan from {{url}}.', writes: { repo: PLAN_REPO, paths: ['goals/team/'] } },
    event: { trigger: 'merged', pr: mergedPr(prNumber), addedReviewRequests: [] },
  }, new AbortController().signal);
  return { run, openedPrs, notices, warnings };
}

async function commitFile(targetPath: string, relativePath: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(targetPath, relativePath)), { recursive: true });
  await fs.appendFile(path.join(targetPath, relativePath), text);
  await git(['add', '-A'], targetPath);
  await git(['commit', '-m', `update ${relativePath}`], targetPath);
}

async function squashMergeRollingBranch(root: string, originDir: string): Promise<string> {
  const mergeDir = path.join(root, 'squash');
  await git(['clone', '--quiet', originDir, mergeDir], root);
  await git(['merge', '--squash', `origin/${workflowWriteBranch(RULE.id)}`], mergeDir);
  await git(['commit', '-m', 'squash plan updates'], mergeDir);
  await git(['push', 'origin', 'main'], mergeDir);
  return git(['rev-parse', 'HEAD'], mergeDir);
}

test('merged pull requests add one commit each to the rolling plan branch, and a squash-merged branch restarts from the default branch', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-writes-'));
  try {
    const originDir = await planOrigin(root);
    const harness = writeHarness(root, originDir, (targetPath, prNumber) => commitFile(targetPath, 'goals/team/plan.md', `- merged #${prNumber}\n`));
    const branchRef = `refs/heads/${workflowWriteBranch(RULE.id)}`;

    await harness.run(11);
    const firstTip = await git(['rev-parse', branchRef], originDir);
    await harness.run(12);
    assert.equal(await git(['rev-parse', `${branchRef}^`], originDir), firstTip, harness.warnings.join('\n'));
    assert.equal(await git(['show', `${branchRef}:goals/team/plan.md`], originDir), '# Plan\n- merged #11\n- merged #12');

    const squashedMain = await squashMergeRollingBranch(root, originDir);
    await harness.run(13);
    assert.equal(await git(['rev-parse', `${branchRef}^`], originDir), squashedMain, harness.warnings.join('\n'));
    assert.equal(await git(['show', `${branchRef}:goals/team/plan.md`], originDir), '# Plan\n- merged #11\n- merged #12\n- merged #13');
    assert.deepEqual(new Set(harness.openedPrs.map((opened) => `${opened.repo} ${opened.head} into ${opened.base}`)), new Set([`${PLAN_REPO} ${workflowWriteBranch(RULE.id)} into main`]));
    assert.deepEqual(harness.notices, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a session commit that changes a file outside the write paths is never pushed, even when a later commit reverts it', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-writes-outside-'));
  try {
    const originDir = await planOrigin(root);
    const harness = writeHarness(root, originDir, async (targetPath) => {
      await commitFile(targetPath, 'README.md', 'steered\n');
      await git(['revert', '--no-edit', 'HEAD'], targetPath);
      await commitFile(targetPath, 'goals/team/plan.md', '- fine\n');
    });

    await harness.run(13);
    assert.deepEqual(harness.openedPrs, []);
    const rollingBranchLookup = await tryGit(['rev-parse', '--verify', `refs/heads/${workflowWriteBranch(RULE.id)}`], originDir);
    assert.equal(rollingBranchLookup.ok, false);
    assert.match(harness.notices.join('\n'), /outside goals\/team\/, first "README\.md"/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a workflow whose agent died at launch tells the operator why nothing was pushed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workflows-write-dead-agent-'));
  try {
    const originDir = await planOrigin(root);
    const harness = writeHarness(root, originDir, async () => {}, 'claude-code exited on its own: Invalid API key');
    await harness.run(41);
    assert.equal(harness.notices.length, 1);
    assert.match(harness.notices[0] ?? '', /was not pushed: claude-code exited on its own: Invalid API key/);
    assert.deepEqual(harness.openedPrs, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
