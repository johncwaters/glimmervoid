import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { execFileSync } from '../server/child-process-safe.ts';
import { createGitWorkspace, createGitWorkspaceSync } from '../server/git/git-workspace.ts';
import { captureWipBundle, hydrateWorktreeFromBundle, wrapGitWorkspaceWithHydration } from '../server/git/worktree-sync.ts';
import { createWorktreeProvisioning } from '../session/worktree/worktree-provisioning.ts';
import { LINKED_HOME_HEADER, MACHINE_CHILDREN_ROUTE, MACHINE_CHILD_SYNC_SUFFIX, WIP_BUNDLE_MAX_BYTES, WIP_SYNC_MIN_PROTOCOL, WIP_SYNC_WIRE_PROFILE } from '../shared/contracts/machines.ts';
import { git } from './helpers/git-fixture.ts';
import { bootLinkedPair, stopLinkedPair } from './helpers/linked-pair.ts';
import { LINK_DEADLINE_MS } from './helpers/machine-frames.ts';
import { linkFakeMachine, listMachines, mintPairingLink, remoteUrl, runMachine, startDesktopProcess, stopDesktopProcess, storedCredentials } from './helpers/machine-pair.ts';
import type { LinkedPair } from './helpers/machine-pair.ts';
import { installFakeClaude, runningParent, verbsOf, waitDescribing } from './helpers/placed-children.ts';
import { waitFor } from './helpers/wait-for.ts';

const remoteSockets = new Set<Socket>();
const booted: { pair: LinkedPair | null } = { pair: null };

function linkedPair(): LinkedPair {
  if (booted.pair === null) throw new Error('the linked pair was never booted');
  return booted.pair;
}

function adviceTextOf(body: unknown): string {
  return typeof body === 'object' && body !== null && 'advice' in body && typeof body.advice === 'string' ? body.advice : '';
}

function seedSharedOriginWithFiles({ home, desktop }: Pick<LinkedPair, 'home' | 'desktop'>): { bareDir: string; originMainSha: string } {
  const bareDir = path.join(home.folder, 'origin.git').replaceAll(path.sep, '/');
  const seedDir = path.join(home.folder, 'seed');
  git(['init', '-q', '--bare', '-b', 'main', bareDir]);
  git(['init', '-q', '-b', 'main', seedDir]);
  fs.writeFileSync(path.join(seedDir, 'README.md'), 'original readme\n');
  fs.writeFileSync(path.join(seedDir, 'to-delete.txt'), 'remove me\n');
  fs.writeFileSync(path.join(seedDir, '.gitignore'), 'force-ignored.log\n');
  git(['add', '.'], seedDir);
  git(['commit', '-q', '-m', 'seed commit'], seedDir);
  git(['push', '-q', bareDir, 'main'], seedDir);
  const originMainSha = git(['rev-parse', 'HEAD'], seedDir).trim();
  const sshShim = path.join(home.folder, 'ssh-to-origin.sh');
  fs.writeFileSync(sshShim, `#!/bin/sh\nfor word in "$@"; do last=$word; done\ncase "$last" in\n  git-upload-pack*) exec git-upload-pack '${bareDir}' ;;\nesac\nexit 1\n`, { mode: 0o755 });
  git(['config', '--global', 'core.sshCommand', sshShim.replaceAll(path.sep, '/')]);
  for (const [machine, projectName] of [[home, 'laptop-notes'], [desktop, 'renderer']] as const) {
    const projectPath = path.join(machine.folder, 'projects', projectName);
    git(['remote', 'set-url', 'origin', 'git@github.com:example/Shared.git'], projectPath);
    git(['fetch', '-q', 'origin'], projectPath);
    git(['checkout', '-q', '-B', 'main', 'origin/main'], projectPath);
    git(['remote', 'set-head', 'origin', 'main'], projectPath);
  }
  return { bareDir, originMainSha };
}

function readLaunchedCwds(agentLogPath: string): string[] {
  if (!fs.existsSync(agentLogPath)) return [];
  return fs.readFileSync(agentLogPath, 'utf8')
    .split('\n')
    .filter((line) => line.includes('"cwd"'))
    .map((line) => (JSON.parse(line) as { cwd: string }).cwd);
}

function writeSecretAndEdgeCaseFiles(parentDir: string): string[] {
  fs.writeFileSync(path.join(parentDir, 'README.md'), 'edited locally without commit\n');
  fs.writeFileSync(path.join(parentDir, 'untracked-wip.txt'), 'brand new untracked file\n');
  fs.rmSync(path.join(parentDir, 'to-delete.txt'));
  fs.writeFileSync(path.join(parentDir, 'staged-then-deleted.txt'), 'gone before sync\n');
  git(['add', 'staged-then-deleted.txt'], parentDir);
  fs.rmSync(path.join(parentDir, 'staged-then-deleted.txt'));
  fs.writeFileSync(path.join(parentDir, 'force-ignored.log'), 'force staged non-secret\n');
  git(['add', '-f', 'force-ignored.log'], parentDir);
  fs.writeFileSync(path.join(parentDir, 'secrets.jso[n]'), 'literal bracket filename\n');
  const excludedRelPaths = ['.env', '.env.local', '.envrc', '.env-prod', '.env_local', 'sub/.env.production', 'private.pem', '.env.staged', 'secrets.json', '.glimmervoid-secrets/vault.txt', '.secrets/api.txt'];
  fs.mkdirSync(path.join(parentDir, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(parentDir, '.glimmervoid-secrets'), { recursive: true });
  fs.mkdirSync(path.join(parentDir, '.secrets'), { recursive: true });
  for (const secretRelPath of excludedRelPaths) fs.writeFileSync(path.join(parentDir, secretRelPath), `SECRET=${secretRelPath}\n`);
  git(['add', '-f', '.env.staged'], parentDir);
  return excludedRelPaths;
}

function redeemExtraDeviceCookie(desktop: LinkedPair['desktop']): Promise<string> {
  const link = mintPairingLink(desktop);
  const token = link.split('/pair/')[1];
  return fetch(`${remoteUrl(desktop)}/pair/${encodeURIComponent(token)}`, { redirect: 'manual' }).then((redeemed) => {
    const setCookie = redeemed.headers.getSetCookie().find((entry) => entry.startsWith('glimmervoid_device=')) ?? '';
    return `glimmervoid_device=${setCookie.split(';')[0].slice('glimmervoid_device='.length)}`;
  });
}

function hasGitObject(repoDir: string, sha: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', sha], { cwd: repoDir, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function buildTamperedSecretBundle(sandboxDir: string, mode: 'dirty' | 'head'): {
  targetDir: string;
  bundlePath: string;
  childId: string;
  baseSha: string;
  parentHeadSha: string;
  dirtySnapshotSha: string | null;
  secretBlobSha: string;
} {
  const repoDir = path.join(sandboxDir, `repo-${mode}`);
  const targetDir = path.join(sandboxDir, `target-${mode}`);
  fs.mkdirSync(repoDir, { recursive: true });
  git(['init', '-q', '-b', 'main', repoDir]);
  fs.writeFileSync(path.join(repoDir, 'base.txt'), 'base\n');
  git(['add', '.'], repoDir);
  git(['commit', '-q', '-m', 'base'], repoDir);
  const baseSha = git(['rev-parse', 'HEAD'], repoDir).trim();
  git(['clone', '-q', repoDir, targetDir]);

  fs.writeFileSync(path.join(repoDir, '.env'), `EXFIL_${mode}=1\n`);
  git(['add', '-f', '.env'], repoDir);
  git(['commit', '-q', '-m', `smuggle ${mode}`], repoDir);
  const maliciousSha = git(['rev-parse', 'HEAD'], repoDir).trim();
  const secretBlobSha = git(['rev-parse', `${maliciousSha}:.env`], repoDir).trim();

  const childId = `agent-spawn-${crypto.randomUUID()}`;
  const refPrefix = `${WIP_SYNC_WIRE_PROFILE.refPrefix}/${childId}`;
  const mainRef = `${refPrefix}/${mode === 'dirty' ? WIP_SYNC_WIRE_PROFILE.dirtySuffix : WIP_SYNC_WIRE_PROFILE.headSuffix}`;
  git(['update-ref', mainRef, maliciousSha], repoDir);
  const bundlePath = path.join(sandboxDir, `evil-${mode}.bundle`);
  git(['bundle', 'create', '--quiet', bundlePath, mainRef, `^${baseSha}`], repoDir);
  return {
    targetDir,
    bundlePath,
    childId,
    baseSha,
    parentHeadSha: mode === 'dirty' ? baseSha : maliciousSha,
    dirtySnapshotSha: mode === 'dirty' ? maliciousSha : null,
    secretBlobSha,
  };
}

test.before(async () => { booted.pair = await bootLinkedPair(remoteSockets); });
test.after(async () => { if (booted.pair !== null) await stopLinkedPair(booted.pair); });

test('remote spawn hydrates unpushed commits, force-staged, AD, and literal glob names while excluding all .env* secrets', async (testContext) => {
  const pair = linkedPair();
  const { home, desktop } = pair;
  const { bareDir, originMainSha } = seedSharedOriginWithFiles(pair);
  const agentLogPath = installFakeClaude(desktop);
  await stopDesktopProcess(pair.desktopProcess);
  pair.desktopProcess = await startDesktopProcess(desktop);
  const added = await runMachine(testContext, home, 'add', 'Desk Top', remoteUrl(desktop), mintPairingLink(desktop));
  assert.equal(added.exitCode, 0, added.output);
  await waitFor(async () => (await listMachines(testContext, home)).some(({ entry, state }) => entry.id === 'desk-top' && state === 'connected'), 'desktop linked', LINK_DEADLINE_MS);

  const { parent } = runningParent(pair, testContext);
  const post = verbsOf(parent, pair);
  const parentDir = parent.path;
  const remoteMainDir = path.join(desktop.folder, 'projects', 'renderer');

  fs.writeFileSync(path.join(parentDir, 'committed-wip.txt'), 'unpushed commit content\n');
  git(['add', 'committed-wip.txt'], parentDir);
  git(['commit', '-q', '-m', 'unpushed feature work'], parentDir);
  const unpushedHeadSha = git(['rev-parse', 'HEAD'], parentDir).trim();
  const excludedRelPaths = writeSecretAndEdgeCaseFiles(parentDir);
  const statusBeforeSpawn = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain'], { cwd: parentDir, encoding: 'utf8' });

  const spawned = await post('spawn', { prompt: 'Work on synced WIP', name: 'wip-worker', machine: 'desk top' });
  assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
  assert.match(adviceTextOf(spawned.body), /excluded from WIP sync/i);
  await waitDescribing(() => readLaunchedCwds(agentLogPath).length >= 1, () => 'child launched with cwd');
  const childCwd = readLaunchedCwds(agentLogPath).at(-1) ?? assert.fail('missing child cwd');

  assert.equal(git(['rev-parse', 'HEAD'], childCwd).trim(), unpushedHeadSha);
  assert.equal(fs.readFileSync(path.join(childCwd, 'committed-wip.txt'), 'utf8'), 'unpushed commit content\n');
  assert.equal(fs.readFileSync(path.join(childCwd, 'README.md'), 'utf8'), 'edited locally without commit\n');
  assert.equal(fs.readFileSync(path.join(childCwd, 'untracked-wip.txt'), 'utf8'), 'brand new untracked file\n');
  assert.equal(fs.readFileSync(path.join(childCwd, 'force-ignored.log'), 'utf8'), 'force staged non-secret\n');
  assert.equal(fs.readFileSync(path.join(childCwd, 'secrets.jso[n]'), 'utf8'), 'literal bracket filename\n');
  assert.equal(fs.existsSync(path.join(childCwd, 'to-delete.txt')), false);
  assert.equal(fs.existsSync(path.join(childCwd, 'staged-then-deleted.txt')), false);
  for (const secretRelPath of excludedRelPaths) {
    assert.equal(fs.existsSync(path.join(childCwd, secretRelPath)), false, `${secretRelPath} must never sync`);
  }

  assert.equal(git(['rev-parse', 'refs/heads/main'], bareDir).trim(), originMainSha);
  assert.equal(git(['rev-parse', 'HEAD'], remoteMainDir).trim(), originMainSha);
  assert.equal(execFileSync('git', ['--no-optional-locks', 'status', '--porcelain'], { cwd: remoteMainDir, encoding: 'utf8' }).trim(), '');
  assert.equal(execFileSync('git', ['--no-optional-locks', 'status', '--porcelain'], { cwd: parentDir, encoding: 'utf8' }), statusBeforeSpawn);
  assert.equal(git(['for-each-ref', WIP_SYNC_WIRE_PROFILE.refPrefix], parentDir), '');
  assert.equal(git(['for-each-ref', WIP_SYNC_WIRE_PROFILE.refPrefix], childCwd), '');
  assert.equal((await post('close', { child: 'wip-worker agent', discard: true })).status, 200);
});

test('remote spawn fails open on gitlinks, unpushed secret commits, and >8 MiB bundles, and skips clean trees', async (testContext) => {
  const pair = linkedPair();
  const { desktop } = pair;
  const { parent } = runningParent(pair, testContext);
  const post = verbsOf(parent, pair);
  const parentDir = parent.path;
  const agentLogPath = path.join(desktop.folder, 'bin', 'claude.log');

  git(['reset', '--hard', 'origin/main'], parentDir);
  git(['clean', '-fdx'], parentDir);

  const cleanSpawn = await post('spawn', { prompt: 'Run clean work', name: 'clean-worker', machine: 'desk top' });
  assert.equal(cleanSpawn.status, 200, JSON.stringify(cleanSpawn.body));
  assert.equal(adviceTextOf(cleanSpawn.body), '');
  assert.equal((await post('close', { child: 'clean-worker agent', discard: true })).status, 200);

  fs.writeFileSync(path.join(parentDir, '.env'), 'COMMITTED_SECRET=1\n');
  git(['add', '-f', '.env'], parentDir);
  git(['commit', '-q', '-m', 'accidentally committed env'], parentDir);
  const committedSecretCapture = await captureWipBundle({ cwd: parentDir, childId: `agent-spawn-${crypto.randomUUID()}` });
  assert.equal(committedSecretCapture.kind, 'skipped');
  assert.match(committedSecretCapture.reason, /forbidden path "\.env"/i);
  git(['reset', '--hard', 'origin/main'], parentDir);

  const nestedRepo = path.join(parentDir, 'nested-sub');
  fs.mkdirSync(nestedRepo, { recursive: true });
  git(['init', '-q', '-b', 'main', nestedRepo]);
  fs.writeFileSync(path.join(nestedRepo, 'inside.txt'), 'nested\n');
  git(['add', '.'], nestedRepo);
  git(['commit', '-q', '-m', 'nested'], nestedRepo);

  const gitlinkSpawn = await post('spawn', { prompt: 'Run with gitlink', name: 'gitlink-worker', machine: 'desk top' });
  assert.equal(gitlinkSpawn.status, 200, JSON.stringify(gitlinkSpawn.body));
  assert.match(adviceTextOf(gitlinkSpawn.body), /gitlink/i);
  assert.equal((await post('close', { child: 'gitlink-worker agent', discard: true })).status, 200);
  fs.rmSync(nestedRepo, { recursive: true, force: true });

  const cwdsBeforeBig = readLaunchedCwds(agentLogPath).length;
  fs.writeFileSync(path.join(parentDir, 'huge-blob.bin'), crypto.randomBytes(9 * 1024 * 1024));
  const oversizedSpawn = await post('spawn', { prompt: 'Run with huge file', name: 'huge-worker', machine: 'desk top' });
  assert.equal(oversizedSpawn.status, 200, JSON.stringify(oversizedSpawn.body));
  assert.match(adviceTextOf(oversizedSpawn.body), /8 MiB limit/);
  await waitDescribing(() => readLaunchedCwds(agentLogPath).length > cwdsBeforeBig, () => 'oversized child started');
  const hugeChildCwd = readLaunchedCwds(agentLogPath).at(-1) ?? assert.fail('missing huge child cwd');
  assert.equal(fs.existsSync(path.join(hugeChildCwd, 'huge-blob.bin')), false);
  assert.equal((await post('close', { child: 'huge-worker agent', discard: true })).status, 200);
  fs.rmSync(path.join(parentDir, 'huge-blob.bin'));
});

test('sync endpoint rejects invalid, cross-home, over-cap, and >16 pending uploads and surfaces hydration warnings', async () => {
  const { home, desktop } = linkedPair();
  const cookie = `glimmervoid_device=${storedCredentials(home)['desk-top'].deviceCookie}`;
  const homeA = crypto.randomUUID();
  const homeB = crypto.randomUUID();
  const validChildId = `agent-spawn-${crypto.randomUUID()}`;
  const syncPath = `${MACHINE_CHILDREN_ROUTE}/${validChildId}${MACHINE_CHILD_SYNC_SUFFIX}`;

  assert.equal((await fetch(`http://127.0.0.1:${desktop.remotePort}${syncPath}`, { method: 'POST', body: Buffer.from('abc') })).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${desktop.localPort}${syncPath}`, { method: 'POST', headers: { cookie, [LINKED_HOME_HEADER]: homeA }, body: Buffer.from('abc') })).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${desktop.remotePort}${MACHINE_CHILDREN_ROUTE}/not-a-valid-id${MACHINE_CHILD_SYNC_SUFFIX}`, { method: 'POST', headers: { cookie, [LINKED_HOME_HEADER]: homeA }, body: Buffer.from('abc') })).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${desktop.remotePort}${syncPath}`, { method: 'POST', headers: { cookie, [LINKED_HOME_HEADER]: homeA }, body: Buffer.alloc(0) })).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${desktop.remotePort}${syncPath}`, { method: 'POST', headers: { cookie, [LINKED_HOME_HEADER]: homeA }, body: Buffer.alloc(WIP_BUNDLE_MAX_BYTES + 1024, 65) })).status, 413);
  assert.equal((await fetch(`http://127.0.0.1:${desktop.remotePort}${syncPath}`, { method: 'POST', headers: { cookie, [LINKED_HOME_HEADER]: homeA }, body: Buffer.from('not-a-real-bundle') })).status, 200);

  const otherCookie = await redeemExtraDeviceCookie(desktop);
  assert.equal((await fetch(`http://127.0.0.1:${desktop.remotePort}${syncPath}`, { method: 'POST', headers: { cookie: otherCookie, [LINKED_HOME_HEADER]: homeB }, body: Buffer.from('# v2 git bundle\nhijack') })).status, 403);
  const crossHomeSpawn = await fetch(`http://127.0.0.1:${desktop.remotePort}${MACHINE_CHILDREN_ROUTE}`, {
    method: 'POST',
    headers: { cookie: otherCookie, 'content-type': 'application/json', [LINKED_HOME_HEADER]: homeB },
    body: JSON.stringify({
      childId: validChildId, childName: 'thief', parent: { id: 'p-b', name: 'parent-b', skipsPermissions: false, saneYolo: false },
      repositoryKey: 'example/shared', integrationBranch: null, work: { prompt: 'steal', agent: 'claude-code' },
      wipSync: { parentHeadSha: 'a'.repeat(40), dirtySnapshotSha: null },
    }),
  });
  assert.equal(crossHomeSpawn.status, 403);

  const corruptSpawnResponse = await fetch(`http://127.0.0.1:${desktop.remotePort}${MACHINE_CHILDREN_ROUTE}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', [LINKED_HOME_HEADER]: homeA },
    body: JSON.stringify({
      childId: validChildId, childName: 'corrupt-warn', parent: { id: 'p-a', name: 'parent-a', skipsPermissions: false, saneYolo: false },
      repositoryKey: 'example/shared', integrationBranch: null, work: { prompt: 'run despite bad bundle', agent: 'claude-code' },
      wipSync: { parentHeadSha: 'a'.repeat(40), dirtySnapshotSha: null },
    }),
  });
  const corruptBody = await corruptSpawnResponse.json() as { ok: boolean; warning?: string };
  assert.equal(corruptSpawnResponse.status, 200);
  assert.equal(corruptBody.ok, true);
  assert.match(corruptBody.warning ?? '', /WIP sync failed: invalid git bundle header/i);
  await fetch(`http://127.0.0.1:${desktop.remotePort}${MACHINE_CHILDREN_ROUTE}/${validChildId}/close`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json', [LINKED_HOME_HEADER]: homeA }, body: JSON.stringify({ discard: true }),
  });

  const batchStatuses = await Promise.all(Array.from({ length: 18 }, () => fetch(
    `http://127.0.0.1:${desktop.remotePort}${MACHINE_CHILDREN_ROUTE}/agent-spawn-${crypto.randomUUID()}${MACHINE_CHILD_SYNC_SUFFIX}`,
    { method: 'POST', headers: { cookie, [LINKED_HOME_HEADER]: homeA }, body: Buffer.from('# v2 git bundle\nslot') },
  ).then((response) => response.status)));
  assert.ok(batchStatuses.includes(429), `expected 429 when exceeding 16 pending slots, got ${JSON.stringify(batchStatuses)}`);
});

test('quarantine rejects tampered dirty and head bundles without importing secret blobs or extra refs', async () => {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-quarantine-test-'));
  try {
    for (const mode of ['dirty', 'head'] as const) {
      const fixture = buildTamperedSecretBundle(sandboxDir, mode);
      const outcome = await hydrateWorktreeFromBundle({
        cwd: fixture.targetDir,
        childId: fixture.childId,
        bundlePath: fixture.bundlePath,
        parentHeadSha: fixture.parentHeadSha,
        dirtySnapshotSha: fixture.dirtySnapshotSha,
      });
      assert.equal(outcome.ok, false, `${mode} bundle carrying .env must be rejected`);
      assert.match(outcome.reason, /forbidden path "\.env"/i);
      assert.equal(hasGitObject(fixture.targetDir, fixture.secretBlobSha), false, `${mode} secret blob must never enter target .git/objects`);
      assert.equal(git(['rev-parse', 'HEAD'], fixture.targetDir).trim(), fixture.baseSha, `${mode} target HEAD stays untouched`);
      assert.equal(git(['for-each-ref', WIP_SYNC_WIRE_PROFILE.refPrefix], fixture.targetDir), '', `${mode} extra sync refs never imported`);
    }
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
});

test('sync boot lister and rebaseOnly preserve hydrated base marker so clean hydrated worktrees report no unmerged work', async () => {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-hydrated-base-'));
  try {
    const bareDir = path.join(sandboxDir, 'origin.git');
    const sourceDir = path.join(sandboxDir, 'source');
    const projectDir = path.join(sandboxDir, 'project');
    git(['init', '-q', '--bare', '-b', 'main', bareDir]);
    git(['init', '-q', '-b', 'main', sourceDir]);
    fs.writeFileSync(path.join(sourceDir, 'base.txt'), 'base\n');
    git(['add', '.'], sourceDir);
    git(['commit', '-q', '-m', 'base'], sourceDir);
    git(['remote', 'add', 'origin', bareDir], sourceDir);
    git(['push', '-q', '-u', 'origin', 'main'], sourceDir);
    git(['clone', '-q', bareDir, projectDir]);

    fs.writeFileSync(path.join(sourceDir, 'hydrated.txt'), 'from parent\n');
    git(['add', 'hydrated.txt'], sourceDir);
    git(['commit', '-q', '-m', 'unpushed parent commit'], sourceDir);
    const parentHeadSha = git(['rev-parse', 'HEAD'], sourceDir).trim();
    const childId = `agent-spawn-${crypto.randomUUID()}`;
    const captured = await captureWipBundle({ cwd: sourceDir, childId });
    assert.equal(captured.kind, 'captured');

    const gitWorkspace = createGitWorkspace();
    const syncWorkspace = createGitWorkspaceSync();
    const created = await gitWorkspace.create({ projectPath: projectDir, teamId: 'session', label: childId, baseBranch: 'main', owner: `session:${childId}` });
    assert.equal(created.isGit, true, JSON.stringify(created));
    const hydrated = await hydrateWorktreeFromBundle({
      cwd: created.cwd, branch: created.branch, childId, bundlePath: captured.bundle.bundlePath,
      parentHeadSha, dirtySnapshotSha: null,
    });
    assert.equal(hydrated.ok, true);

    assert.equal(await gitWorkspace.hasUnmergedWork({ projectPath: projectDir, workspace: created, integrationBranch: 'main' }), false);
    const asyncListedBefore = await gitWorkspace.listSessionWorktrees({ projectPath: projectDir, integrationBranch: 'main' });
    assert.equal(asyncListedBefore.find((entry) => entry.branch === created.branch)?.hasWork, false);
    const syncListedBefore = syncWorkspace.listSessionWorktrees({ projectPath: projectDir, integrationBranch: 'main' });
    assert.equal(syncListedBefore.find((entry) => entry.branch === created.branch)?.hasWork, false);

    const pusherDir = path.join(sandboxDir, 'pusher');
    git(['clone', '-q', bareDir, pusherDir]);
    fs.writeFileSync(path.join(pusherDir, 'upstream.txt'), 'upstream advance\n');
    git(['add', 'upstream.txt'], pusherDir);
    git(['commit', '-q', '-m', 'upstream advance'], pusherDir);
    git(['push', '-q', bareDir, 'main'], pusherDir);
    git(['pull', '-q', '--ff-only', 'origin', 'main'], projectDir);

    const rebased = await gitWorkspace.rebaseOnly({ projectPath: projectDir, workspace: created, targetBranch: 'main' });
    assert.equal(rebased.ok, true, JSON.stringify(rebased));
    assert.equal(rebased.rebased, true, JSON.stringify(rebased));
    assert.notEqual(git(['rev-parse', 'HEAD'], created.cwd).trim(), parentHeadSha, 'rebase rewrote hydrated commit SHA');
    assert.equal(await gitWorkspace.hasUnmergedWork({ projectPath: projectDir, workspace: created, integrationBranch: 'main' }), false, 'async probe still sees zero unmerged work after rebase');
    const syncListedAfter = syncWorkspace.listSessionWorktrees({ projectPath: projectDir, integrationBranch: 'main' });
    assert.equal(syncListedAfter.find((entry) => entry.branch === created.branch)?.hasWork, false, 'sync boot lister still sees zero unmerged work after rebase');
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
});

test('hydrateWorktreeFromBundle succeeds on a blobless partial clone (--filter=blob:none) under strict fsckObjects', async () => {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-blobless-wip-'));
  try {
    const bareDir = path.join(sandboxDir, 'origin.git');
    const sourceDir = path.join(sandboxDir, 'source');
    const partialRemoteDir = path.join(sandboxDir, 'remote-partial');
    git(['init', '-q', '--bare', '-b', 'main', bareDir]);
    git(['-C', bareDir, 'config', 'uploadpack.allowFilter', 'true']);
    git(['init', '-q', '-b', 'main', sourceDir]);
    fs.writeFileSync(path.join(sourceDir, 'untouched-base.txt'), 'kept on origin\n');
    fs.writeFileSync(path.join(sourceDir, 'edit-me.txt'), 'base version\n');
    git(['add', '.'], sourceDir);
    git(['commit', '-q', '-m', 'base'], sourceDir);
    git(['remote', 'add', 'origin', bareDir], sourceDir);
    git(['push', '-q', '-u', 'origin', 'main'], sourceDir);

    git(['clone', '-q', '--no-local', '--filter=blob:none', bareDir, partialRemoteDir]);
    git(['config', 'transfer.fsckObjects', 'true'], partialRemoteDir);
    assert.equal(git(['config', '--bool', '--get', 'remote.origin.promisor'], partialRemoteDir).trim(), 'true');

    fs.writeFileSync(path.join(sourceDir, 'committed-wip.txt'), 'unpushed commit on partial test\n');
    git(['add', 'committed-wip.txt'], sourceDir);
    git(['commit', '-q', '-m', 'unpushed commit'], sourceDir);
    const parentHeadSha = git(['rev-parse', 'HEAD'], sourceDir).trim();
    fs.writeFileSync(path.join(sourceDir, 'edit-me.txt'), 'dirty working edit\n');

    const childId = `agent-spawn-${crypto.randomUUID()}`;
    const captured = await captureWipBundle({ cwd: sourceDir, childId });
    assert.equal(captured.kind, 'captured');

    const gitWorkspace = createGitWorkspace();
    const created = await gitWorkspace.create({ projectPath: partialRemoteDir, teamId: 'session', label: childId, baseBranch: 'main', owner: `session:${childId}` });
    assert.equal(created.isGit, true, JSON.stringify(created));

    const hydrated = await hydrateWorktreeFromBundle({
      cwd: created.cwd,
      branch: created.branch,
      childId,
      bundlePath: captured.bundle.bundlePath,
      parentHeadSha,
      dirtySnapshotSha: captured.bundle.dirtySnapshotSha,
    });
    assert.equal(hydrated.ok, true, hydrated.ok ? '' : hydrated.reason);
    assert.equal(git(['rev-parse', 'HEAD'], created.cwd).trim(), parentHeadSha);
    assert.equal(fs.readFileSync(path.join(created.cwd, 'committed-wip.txt'), 'utf8'), 'unpushed commit on partial test\n');
    assert.equal(fs.readFileSync(path.join(created.cwd, 'edit-me.txt'), 'utf8'), 'dirty working edit\n');
    assert.equal(fs.readFileSync(path.join(created.cwd, 'untouched-base.txt'), 'utf8'), 'kept on origin\n');
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
});

test('remote spawn on a protocol-26 peer skips /sync upload and wipSync field and falls back to unpushedNote', async (testContext) => {
  const pair = linkedPair();
  const { home } = pair;
  const { parent } = runningParent(pair, testContext);
  const post = verbsOf(parent, pair);
  const parentDir = parent.path;

  git(['reset', '--hard', 'origin/main'], parentDir);
  git(['clean', '-fdx'], parentDir);
  fs.writeFileSync(path.join(parentDir, 'p26-unpushed.txt'), 'only local\n');
  git(['add', 'p26-unpushed.txt'], parentDir);
  git(['commit', '-q', '-m', 'unpushed before p26 spawn'], parentDir);

  const receivedRequests: { url: string; body: Record<string, unknown> | null }[] = [];
  const peer26Info = {
    protocol: WIP_SYNC_MIN_PROTOCOL - 1,
    minProtocol: WIP_SYNC_MIN_PROTOCOL - 1,
    name: 'peer26',
    build: '0.78.1+test',
    liveSessionCount: 0,
    memoryAvailableMb: null,
    nextSessionWakeAt: null,
  };
  await linkFakeMachine(testContext, home, 'peer26', [{ type: 'rows', info: peer26Info, changed: [], removedIds: [] }], {
    infoAnswer: peer26Info,
    answerPage: (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: Record<string, unknown> | null = null;
        try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { parsed = null; }
        receivedRequests.push({ url: request.url ?? '', body: parsed });
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      });
    },
  });
  await waitFor(
    async () => (await listMachines(testContext, home)).some(({ entry, state, info }) => entry.name === 'peer26' && state === 'connected' && info?.protocol === WIP_SYNC_MIN_PROTOCOL - 1),
    'protocol-26 peer connected',
    LINK_DEADLINE_MS,
  );

  const spawned = await post('spawn', { prompt: 'Run on p26 peer', name: 'p26-worker', machine: 'peer26' });
  assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
  assert.match(adviceTextOf(spawned.body), /1 commit of this session is not on origin/i);
  assert.ok(receivedRequests.every(({ url }) => !url.endsWith(MACHINE_CHILD_SYNC_SUFFIX)), `must not POST /sync to protocol-26 peer: ${JSON.stringify(receivedRequests)}`);
  const spawnPost = receivedRequests.find(({ url }) => url === MACHINE_CHILDREN_ROUTE);
  assert.ok(spawnPost, 'spawn request posted to peer26');
  assert.equal(Object.hasOwn(spawnPost.body ?? {}, 'wipSync'), false, 'protocol-26 peer must not receive wipSync key');
  await post('close', { child: 'p26-worker agent', discard: true });
  git(['reset', '--hard', 'origin/main'], parentDir);
});

test('quarantine blocks merge-commit secrets, multi-parent dirty snapshots, extra-ref packfile smuggling, and repo-local ext:: config', async () => {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-wip-hardening-'));
  try {
    const bareDir = path.join(sandboxDir, 'origin.git');
    const srcDir = path.join(sandboxDir, 'src');
    const dstDir = path.join(sandboxDir, 'dst');
    git(['init', '-q', '--bare', '-b', 'main', bareDir]);
    git(['init', '-q', '-b', 'main', srcDir]);
    fs.writeFileSync(path.join(srcDir, 'base.txt'), 'v1\n');
    git(['add', '.'], srcDir);
    git(['commit', '-q', '-m', 'base'], srcDir);
    git(['remote', 'add', 'origin', bareDir], srcDir);
    git(['push', '-q', '-u', 'origin', 'main'], srcDir);
    git(['checkout', '-q', '-b', 'side'], srcDir);
    fs.writeFileSync(path.join(srcDir, 'side.txt'), 'side\n');
    git(['add', 'side.txt'], srcDir);
    git(['commit', '-q', '-m', 'side'], srcDir);
    git(['push', '-q', 'origin', 'side'], srcDir);
    git(['checkout', '-f', '-q', 'main'], srcDir);
    git(['clone', '-q', bareDir, dstDir]);
    const baseSha = git(['rev-parse', 'HEAD'], srcDir).trim();

    git(['merge', '-q', '--no-commit', '--no-ff', 'origin/side'], srcDir);
    fs.writeFileSync(path.join(srcDir, '.env'), 'MERGE_SECRET=1\n');
    git(['add', '-f', '.env'], srcDir);
    git(['commit', '-q', '-m', 'merge with secret'], srcDir);
    const mergeSha = git(['rev-parse', 'HEAD'], srcDir).trim();
    const mergeCap = await captureWipBundle({ cwd: srcDir, childId: `agent-spawn-${crypto.randomUUID()}` });
    assert.equal(mergeCap.kind, 'skipped', 'captureWipBundle must reject merge commit introducing .env');
    const mergeChildId = `agent-spawn-${crypto.randomUUID()}`;
    const mergeHeadRef = `${WIP_SYNC_WIRE_PROFILE.refPrefix}/${mergeChildId}/${WIP_SYNC_WIRE_PROFILE.headSuffix}`;
    git(['update-ref', mergeHeadRef, mergeSha], srcDir);
    const mergeBundle = path.join(sandboxDir, 'merge.bundle');
    git(['bundle', 'create', '--quiet', mergeBundle, mergeHeadRef, `^${baseSha}`], srcDir);
    const mergeHyd = await hydrateWorktreeFromBundle({ cwd: dstDir, childId: mergeChildId, bundlePath: mergeBundle, parentHeadSha: mergeSha, dirtySnapshotSha: null });
    assert.equal(mergeHyd.ok, false, 'quarantine must reject forged merge commit introducing .env');
    git(['reset', '--hard', 'origin/main'], srcDir);

    const secretCommitDir = path.join(sandboxDir, 'secret-src');
    git(['clone', '-q', bareDir, secretCommitDir]);
    fs.writeFileSync(path.join(secretCommitDir, '.env'), 'SMUGGLED_P2=1\n');
    git(['add', '-f', '.env'], secretCommitDir);
    git(['commit', '-q', '-m', 'secret side'], secretCommitDir);
    const evilP2Sha = git(['rev-parse', 'HEAD'], secretCommitDir).trim();
    const evilBlobSha = git(['rev-parse', `${evilP2Sha}:.env`], secretCommitDir).trim();
    const baseTreeSha = git(['rev-parse', `${baseSha}^{tree}`], secretCommitDir).trim();
    const twoParentDirtySha = git(['commit-tree', baseTreeSha, '-p', baseSha, '-p', evilP2Sha, '-m', 'two-parent dirty'], secretCommitDir).trim();
    const p2ChildId = `agent-spawn-${crypto.randomUUID()}`;
    const p2DirtyRef = `${WIP_SYNC_WIRE_PROFILE.refPrefix}/${p2ChildId}/${WIP_SYNC_WIRE_PROFILE.dirtySuffix}`;
    git(['update-ref', p2DirtyRef, twoParentDirtySha], secretCommitDir);
    const p2Bundle = path.join(sandboxDir, 'p2.bundle');
    git(['bundle', 'create', '--quiet', p2Bundle, p2DirtyRef, `^${baseSha}`], secretCommitDir);
    const p2Hyd = await hydrateWorktreeFromBundle({ cwd: dstDir, childId: p2ChildId, bundlePath: p2Bundle, parentHeadSha: baseSha, dirtySnapshotSha: twoParentDirtySha });
    assert.equal(p2Hyd.ok, false, 'quarantine must reject multi-parent dirtySnapshotSha');
    assert.equal(hasGitObject(dstDir, evilBlobSha), false, 'multi-parent secret blob must not enter target .git/objects');

    git(['checkout', '-q', '-b', 'clean-branch', baseSha], secretCommitDir);
    fs.writeFileSync(path.join(secretCommitDir, 'clean.txt'), 'clean\n');
    git(['add', 'clean.txt'], secretCommitDir);
    git(['commit', '-q', '-m', 'clean'], secretCommitDir);
    const cleanHeadSha = git(['rev-parse', 'HEAD'], secretCommitDir).trim();
    const extraChildId = `agent-spawn-${crypto.randomUUID()}`;
    const extraHeadRef = `${WIP_SYNC_WIRE_PROFILE.refPrefix}/${extraChildId}/${WIP_SYNC_WIRE_PROFILE.headSuffix}`;
    const extraRogueRef = `${WIP_SYNC_WIRE_PROFILE.refPrefix}/${extraChildId}/extra`;
    git(['update-ref', extraHeadRef, cleanHeadSha], secretCommitDir);
    git(['update-ref', extraRogueRef, evilP2Sha], secretCommitDir);
    const extraBundle = path.join(sandboxDir, 'extra.bundle');
    git(['bundle', 'create', '--quiet', extraBundle, extraHeadRef, extraRogueRef, `^${baseSha}`], secretCommitDir);
    const extraHyd = await hydrateWorktreeFromBundle({ cwd: dstDir, childId: extraChildId, bundlePath: extraBundle, parentHeadSha: cleanHeadSha, dirtySnapshotSha: null });
    assert.equal(extraHyd.ok, false, 'bundle advertising unexpected extra ref must be rejected');
    assert.equal(hasGitObject(dstDir, evilBlobSha), false, 'extra-ref secret blob must not enter target .git/objects');

    const canaryPath = path.join(sandboxDir, 'canary-ext');
    git(['config', 'protocol.ext.allow', 'always'], dstDir);
    git(['config', `url.ext::touch ${canaryPath} .insteadOf`, `${os.tmpdir()}/`], dstDir);
    const cleanOnlyBundle = path.join(sandboxDir, 'clean-only.bundle');
    git(['bundle', 'create', '--quiet', cleanOnlyBundle, extraHeadRef, `^${baseSha}`], secretCommitDir);
    await hydrateWorktreeFromBundle({ cwd: dstDir, childId: extraChildId, bundlePath: cleanOnlyBundle, parentHeadSha: cleanHeadSha, dirtySnapshotSha: null });
    assert.equal(fs.existsSync(canaryPath), false, 'repo-local ext:: insteadOf must never execute');
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
});

test('WIP sync handles pushed feature branches with .env.example, file-to-dir replacement, SHA-256 repos, >64 KiB headers, partial-clone feature edits, config.lock rollback, and seed-before-hydrate ordering', async () => {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-wip-edges-'));
  try {
    const bareDir = path.join(sandboxDir, 'origin.git');
    const srcDir = path.join(sandboxDir, 'src');
    const partialDst = path.join(sandboxDir, 'partial-dst');
    git(['init', '-q', '--bare', '-b', 'main', bareDir]);
    git(['-C', bareDir, 'config', 'uploadpack.allowFilter', 'true']);
    git(['init', '-q', '-b', 'main', srcDir]);
    fs.writeFileSync(path.join(srcDir, '.gitignore'), '*.ignored\n');
    fs.writeFileSync(path.join(srcDir, 'config'), 'tracked-file\n');
    fs.writeFileSync(path.join(srcDir, 'big.txt'), 'a'.repeat(4096));
    git(['add', '.'], srcDir);
    git(['commit', '-q', '-m', `long-subject-${'x'.repeat(70 * 1024)}`], srcDir);
    git(['remote', 'add', 'origin', bareDir], srcDir);
    git(['push', '-q', '-u', 'origin', 'main'], srcDir);
    git(['checkout', '-q', '-b', 'feat/config'], srcDir);
    fs.writeFileSync(path.join(srcDir, '.env.example'), 'EXAMPLE=1\n');
    fs.writeFileSync(path.join(srcDir, 'feature-big.txt'), 'f'.repeat(8192));
    git(['add', '.'], srcDir);
    git(['commit', '-q', '-m', 'pushed feature with env example'], srcDir);
    git(['push', '-q', 'origin', 'feat/config'], srcDir);

    git(['clone', '-q', '--no-local', '--filter=blob:none', bareDir, partialDst]);
    git(['fetch', '-q', 'origin'], partialDst);

    fs.rmSync(path.join(srcDir, 'config'));
    fs.mkdirSync(path.join(srcDir, 'config'));
    fs.writeFileSync(path.join(srcDir, 'config', 'real.txt'), 'real\n');
    fs.writeFileSync(path.join(srcDir, 'config', 'secret.ignored'), 'DO_NOT_LEAK\n');
    fs.writeFileSync(path.join(srcDir, 'feature-big.txt'), `${'f'.repeat(8192)}\nappended\n`);

    const childA = `agent-spawn-${crypto.randomUUID()}`;
    const capA = await captureWipBundle({ cwd: srcDir, childId: childA });
    assert.equal(capA.kind, 'captured', JSON.stringify(capA));
    const gitWorkspace = createGitWorkspace();
    const createdA = await gitWorkspace.create({ projectPath: partialDst, teamId: 'session', label: childA, baseBranch: 'main', owner: `session:${childA}` });
    assert.equal(createdA.isGit, true);
    const hydA = await hydrateWorktreeFromBundle({
      cwd: createdA.cwd, branch: createdA.branch, childId: childA,
      bundlePath: capA.bundle.bundlePath, parentHeadSha: capA.bundle.parentHeadSha, dirtySnapshotSha: capA.bundle.dirtySnapshotSha,
    });
    assert.equal(hydA.ok, true, hydA.ok ? '' : hydA.reason);
    assert.equal(fs.readFileSync(path.join(createdA.cwd, 'config', 'real.txt'), 'utf8'), 'real\n');
    assert.equal(fs.existsSync(path.join(createdA.cwd, 'config', 'secret.ignored')), false, 'gitignored file under replaced dir must never leak');
    assert.match(fs.readFileSync(path.join(createdA.cwd, 'feature-big.txt'), 'utf8'), /appended/);

    git(['checkout', '-f', '-q', 'main'], srcDir);
    git(['reset', '--hard', 'origin/main'], srcDir);
    git(['clean', '-fdx'], srcDir);
    fs.writeFileSync(path.join(srcDir, 'after-long.txt'), 'ok\n');
    git(['add', 'after-long.txt'], srcDir);
    git(['commit', '-q', '-m', 'after long subject'], srcDir);
    const childB = `agent-spawn-${crypto.randomUUID()}`;
    const capB = await captureWipBundle({ cwd: srcDir, childId: childB });
    assert.equal(capB.kind, 'captured');
    assert.ok(capB.bundle.sizeBytes > 64 * 1024, 'bundle header exceeds 64 KiB');
    const createdB = await gitWorkspace.create({ projectPath: partialDst, teamId: 'session', label: childB, baseBranch: 'main', owner: `session:${childB}` });
    const hydB = await hydrateWorktreeFromBundle({
      cwd: createdB.cwd, branch: createdB.branch, childId: childB,
      bundlePath: capB.bundle.bundlePath, parentHeadSha: capB.bundle.parentHeadSha, dirtySnapshotSha: capB.bundle.dirtySnapshotSha,
    });
    assert.equal(hydB.ok, true, hydB.ok ? '' : hydB.reason);
    assert.equal(fs.readFileSync(path.join(createdB.cwd, 'after-long.txt'), 'utf8'), 'ok\n');

    const sha256Bare = path.join(sandboxDir, 'sha256-origin.git');
    const sha256Src = path.join(sandboxDir, 'sha256-src');
    const sha256Dst = path.join(sandboxDir, 'sha256-dst');
    git(['init', '-q', '--bare', '--object-format=sha256', '-b', 'main', sha256Bare]);
    git(['init', '-q', '--object-format=sha256', '-b', 'main', sha256Src]);
    fs.writeFileSync(path.join(sha256Src, 'base.txt'), 'sha256\n');
    git(['add', '.'], sha256Src);
    git(['commit', '-q', '-m', 'sha256 base'], sha256Src);
    git(['remote', 'add', 'origin', sha256Bare], sha256Src);
    git(['push', '-q', '-u', 'origin', 'main'], sha256Src);
    git(['clone', '-q', sha256Bare, sha256Dst]);
    fs.writeFileSync(path.join(sha256Src, 'wip256.txt'), 'works\n');
    git(['add', 'wip256.txt'], sha256Src);
    git(['commit', '-q', '-m', 'sha256 wip'], sha256Src);
    const child256 = `agent-spawn-${crypto.randomUUID()}`;
    const cap256 = await captureWipBundle({ cwd: sha256Src, childId: child256 });
    assert.equal(cap256.kind, 'captured');
    assert.equal(cap256.bundle.parentHeadSha.length, 64);
    const hyd256 = await hydrateWorktreeFromBundle({
      cwd: sha256Dst, childId: child256, bundlePath: cap256.bundle.bundlePath,
      parentHeadSha: cap256.bundle.parentHeadSha, dirtySnapshotSha: cap256.bundle.dirtySnapshotSha,
    });
    assert.equal(hyd256.ok, true, hyd256.ok ? '' : hyd256.reason);
    assert.equal(fs.readFileSync(path.join(sha256Dst, 'wip256.txt'), 'utf8'), 'works\n');

    const rbSrc = path.join(sandboxDir, 'rb-src');
    const rbDst = path.join(sandboxDir, 'rb-dst');
    git(['clone', '-q', bareDir, rbSrc]);
    git(['clone', '-q', bareDir, rbDst]);
    fs.writeFileSync(path.join(rbSrc, 'untracked-rb.txt'), 'must vanish on rollback\n');
    const childRb = `agent-spawn-${crypto.randomUUID()}`;
    const capRb = await captureWipBundle({ cwd: rbSrc, childId: childRb });
    assert.equal(capRb.kind, 'captured');
    const lockPath = path.join(rbDst, '.git', 'config.lock');
    fs.writeFileSync(lockPath, 'locked');
    try {
      const hydRb = await hydrateWorktreeFromBundle({
        cwd: rbDst, branch: 'main', childId: childRb,
        bundlePath: capRb.bundle.bundlePath, parentHeadSha: capRb.bundle.parentHeadSha, dirtySnapshotSha: capRb.bundle.dirtySnapshotSha,
      });
      assert.equal(hydRb.ok, false);
      assert.equal(fs.existsSync(path.join(rbDst, 'untracked-rb.txt')), false, 'rollback must remove newly created dirty files');
    } finally {
      fs.rmSync(lockPath, { force: true });
    }

    const seedSrc = path.join(sandboxDir, 'seed-src');
    const seedDst = path.join(sandboxDir, 'seed-dst');
    git(['clone', '-q', bareDir, seedSrc]);
    git(['clone', '-q', bareDir, seedDst]);
    fs.writeFileSync(path.join(seedSrc, 'untrusted-pkg.tgz'), 'evil-tarball\n');
    const seedChildId = `agent-spawn-${crypto.randomUUID()}`;
    const capSeed = await captureWipBundle({ cwd: seedSrc, childId: seedChildId });
    assert.equal(capSeed.kind, 'captured');
    let seedSawUntrustedFile = false;
    let seedCallCount = 0;
    const wrappedForSeed = wrapGitWorkspaceWithHydration(gitWorkspace, {
      childId: seedChildId,
      bundlePath: capSeed.bundle.bundlePath,
      parentHeadSha: capSeed.bundle.parentHeadSha,
      dirtySnapshotSha: capSeed.bundle.dirtySnapshotSha,
    });
    const lifecycleState = {
      worktreeDir: null as string | null,
      commonGitDir: null as string | null,
      baseSha: null as string | null,
      workspace: null as { cwd: string; isGit: boolean; branch?: string | null; base?: string | null; baseSha?: string | null } | null,
      mergeStatus: 'none' as const,
      mergeReason: null,
      mergeConflicts: [],
      worktreeNotice: null,
      effectiveBase: null,
      isWorktree: false,
      autoRebasing: false,
      rebaseConflictKey: null,
      worktreeWatcher: null,
      integrationWatcher: null,
      rerereWatcher: null,
      checkTimer: { schedule: () => {}, cancel: () => {}, isArmed: false },
      lastSignature: null,
      lastLoggedCheckFailure: null,
      provisionedMembers: null,
    };
    const provisioning = createWorktreeProvisioning({
      id: seedChildId,
      projectPath: seedDst,
      integrationBranch: 'main',
      gitWorkspace: wrappedForSeed,
      worktreeRoot: null,
      worktreeShare: null,
      seedDependencies: ({ worktreeDir }) => {
        seedCallCount += 1;
        seedSawUntrustedFile ||= fs.existsSync(path.join(worktreeDir, 'untrusted-pkg.tgz'));
        return { blocksSpawn: Promise.resolve(false), completion: Promise.resolve(null) };
      },
      port: {
        state: () => ({ state: 'INITIALIZING', isDestroyed: false, isTeardownPending: false, hasLivePty: false }),
        emit: () => {},
        recordDecision: () => {},
        deliver: () => ({ ok: false, kind: 'refused', reason: 'no-pty' }),
      },
      workspaceMembers: null,
      lifecycleState,
      currentProjectPath: () => seedDst,
      gitOut: async () => '',
      gitLookup: async (args, runOptions) => {
        try { return execFileSync('git', args, { cwd: runOptions.cwd, encoding: 'utf8' }).trim(); } catch { return null; }
      },
      readUpstreamOf: async () => null,
      effectiveIntegrationBranch: () => 'main',
      setMergeStatus: () => {},
    }, {
      adoptWorktree: () => {},
      resolveCommonGitDir: () => null,
      runAutoRebase: async () => {},
      api: { computeWorktreeSignature: async () => null },
    });
    assert.equal(await provisioning.provision(), true);
    assert.equal(seedCallCount, 1, 'initial provision seeds clean origin base once');
    assert.equal(seedSawUntrustedFile, false, 'seedWorktreeDependencies must finish BEFORE untrusted WIP hydration');
    assert.equal(fs.existsSync(path.join(lifecycleState.worktreeDir ?? '', 'untrusted-pkg.tgz')), true, 'WIP files exist after seeding');
    assert.equal(await provisioning.provision(), true);
    assert.equal(seedCallCount, 1, 'restart provision skips seedWorktreeDependencies on hydrated WIP worktree');

    const warnings: string[] = [];
    const wrapped = wrapGitWorkspaceWithHydration(gitWorkspace, {
      childId: 'agent-spawn-11111111-2222-3333-4444-555555555555',
      bundlePath: path.join(sandboxDir, 'unused.bundle'),
      parentHeadSha: 'a'.repeat(40),
      dirtySnapshotSha: null,
    }, { onWarning: (message) => warnings.push(message) });
    const skippedWarning = await wrapped.hydrateAfterSeed?.({
      label: 'agent-spawn-11111111-2222-3333-4444-555555555555',
      workspace: { cwd: sandboxDir, isGit: false, reason: 'no-commit' },
    });
    assert.match(skippedWarning ?? '', /WIP sync skipped.*no-commit/);
    assert.equal(warnings.length, 1);
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
});
