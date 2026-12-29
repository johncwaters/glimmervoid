import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { errorMessage } from '../../shared/text.ts';
import { SESSION_TRANSFER_MAX_BUNDLE_BYTES } from '../core/transfer-handoff-core.ts';
import { runGit } from './git-exec.ts';
import { repositoryKeyOfFolder } from './repository-projects.ts';
import { withScratchIndex } from './scratch-index.ts';

const GIT_TRANSFER_TIMEOUT_MS = 30_000;
const COMMIT_IDENTITY_ARGS = ['-c', 'user.name=Glimmervoid', '-c', 'user.email=glimmervoid@localhost'];

type ExportWorktreeResult =
  | { ok: true; branch: string | null; headSha: string; hasWip: boolean; bundleBase64: string | null }
  | { ok: false; error: string };

type StageTransferResult =
  | { ok: true; headRef: string | null; wipRef: string | null }
  | { ok: false; error: string };

async function removeTempDir(directory: string): Promise<void> {
  try {
    await fsp.rm(directory, { recursive: true, force: true });
  } catch (error) {
    console.warn(`[session-transfer] could not remove temp dir ${directory}: ${errorMessage(error)}`);
  }
}

async function readOriginUrl(cwd: string): Promise<string | null> {
  const remote = await runGit(['remote', 'get-url', 'origin'], { cwd, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
  return remote.ok ? remote.out : null;
}

export async function readSessionRepositoryKey(cwd: string): Promise<string | null> {
  return repositoryKeyOfFolder(cwd, readOriginUrl);
}

async function createScratchWipCommit(cwd: string, headSha: string): Promise<{ ok: true; wipSha: string | null } | { ok: false; error: string }> {
  const status = await runGit(['--no-optional-locks', 'status', '--porcelain=v1'], { cwd, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
  if (!status.ok) return { ok: false, error: `Could not inspect git status: ${status.err}` };
  if (status.out.trim().length === 0) return { ok: true, wipSha: null };

  const built = await withScratchIndex(cwd, GIT_TRANSFER_TIMEOUT_MS, async (env) => {
    const added = await runGit(['add', '-A'], { cwd, env, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
    if (!added.ok) return { ok: false as const, error: `Could not stage uncommitted changes: ${added.err}` };
    const tree = await runGit(['write-tree'], { cwd, env, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
    if (!tree.ok) return { ok: false as const, error: `Could not snapshot working tree: ${tree.err}` };
    const commit = await runGit([...COMMIT_IDENTITY_ARGS, 'commit-tree', tree.out.trim(), '-p', headSha, '-m', 'glimmervoid-transfer-wip'], { cwd, env, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
    if (!commit.ok) return { ok: false as const, error: `Could not package uncommitted changes: ${commit.err}` };
    return { ok: true as const, wipSha: commit.out.trim() };
  });
  if (!built.ok) return { ok: false, error: `Could not create scratch index: ${built.reason}` };
  return built.value;
}

async function buildBundleBase64(cwd: string, headSha: string, wipSha: string | null): Promise<{ ok: true; bundleBase64: string | null } | { ok: false; error: string }> {
  const unpushed = await runGit(['rev-list', '--count', headSha, '--not', '--remotes=origin'], { cwd, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
  const unpushedCount = unpushed.ok ? Number(unpushed.out.trim()) : 1;
  if (unpushedCount === 0 && wipSha === null) return { ok: true, bundleBase64: null };

  const exportId = crypto.randomBytes(6).toString('hex');
  const headRef = `refs/glimmervoid/transfer/${exportId}/head`;
  const wipRef = `refs/glimmervoid/transfer/${exportId}/wip`;
  const refsToPack: string[] = [];
  if (unpushedCount > 0) refsToPack.push(headRef);
  if (wipSha) refsToPack.push(wipRef);

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-transfer-export-'));
  const bundlePath = path.join(tempDir, 'transfer.bundle');
  try {
    if (unpushedCount > 0) await runGit(['update-ref', headRef, headSha], { cwd, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
    if (wipSha) await runGit(['update-ref', wipRef, wipSha], { cwd, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
    const bundled = await runGit(['bundle', 'create', bundlePath, ...refsToPack, '--not', '--remotes=origin'], { cwd, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
    if (!bundled.ok) return { ok: false, error: `Could not bundle git changes: ${bundled.err}` };
    const stat = await fsp.stat(bundlePath);
    if (stat.size > SESSION_TRANSFER_MAX_BUNDLE_BYTES) {
      return { ok: false, error: 'This session has more than 1 MB of unpushed or uncommitted data to transfer. Push your branch first and try again.' };
    }
    const bytes = await fsp.readFile(bundlePath);
    return { ok: true, bundleBase64: bytes.toString('base64') };
  } finally {
    if (unpushedCount > 0) await runGit(['update-ref', '-d', headRef], { cwd, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
    if (wipSha) await runGit(['update-ref', '-d', wipRef], { cwd, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
    await removeTempDir(tempDir);
  }
}

export async function exportWorktreeTransfer(cwd: string): Promise<ExportWorktreeResult> {
  const head = await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
  if (!head.ok) return { ok: false, error: 'This folder has no git commit to transfer.' };
  const headSha = head.out.trim();
  const branchOutput = await runGit(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
  const branch = branchOutput.ok && branchOutput.out.trim().length > 0 ? branchOutput.out.trim() : null;
  const wip = await createScratchWipCommit(cwd, headSha);
  if (!wip.ok) return wip;
  const bundled = await buildBundleBase64(cwd, headSha, wip.wipSha);
  if (!bundled.ok) return bundled;
  return { ok: true, branch, headSha, hasWip: wip.wipSha !== null, bundleBase64: bundled.bundleBase64 };
}

function parseBundleRefNames(listHeadsOutput: string): { headRef: string | null; wipRef: string | null } {
  let headRef: string | null = null;
  let wipRef: string | null = null;
  for (const line of listHeadsOutput.split('\n')) {
    const refName = line.trim().split(/\s+/)[1] ?? '';
    if (refName.endsWith('/head')) headRef = refName;
    if (refName.endsWith('/wip')) wipRef = refName;
  }
  return { headRef, wipRef };
}

async function unpackBundleIntoRepo(
  repoPath: string,
  bundleBase64: string,
  transferId: string,
  expectedHeadSha: string,
): Promise<StageTransferResult> {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-transfer-import-'));
  const bundlePath = path.join(tempDir, 'transfer.bundle');
  try {
    await fsp.writeFile(bundlePath, Buffer.from(bundleBase64, 'base64'));
    const listed = await runGit(['bundle', 'list-heads', bundlePath], { cwd: repoPath, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
    if (!listed.ok) return { ok: false, error: `Could not read git bundle on this machine: ${listed.err}` };
    const bundleRefs = parseBundleRefNames(listed.out);
    const localHeadRef = bundleRefs.headRef ? `refs/glimmervoid/transfer-head/${transferId}` : null;
    const localWipRef = bundleRefs.wipRef ? `refs/glimmervoid/transfer-wip/${transferId}` : null;
    const refspecs: string[] = [];
    if (bundleRefs.headRef && localHeadRef) refspecs.push(`+${bundleRefs.headRef}:${localHeadRef}`);
    if (bundleRefs.wipRef && localWipRef) refspecs.push(`+${bundleRefs.wipRef}:${localWipRef}`);
    if (refspecs.length === 0) return { ok: false, error: 'The git bundle contained no transferable refs.' };

    const fetched = await runGit(['fetch', bundlePath, ...refspecs], { cwd: repoPath, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
    if (!fetched.ok) return { ok: false, error: `Could not unpack git bundle on this machine: ${fetched.err}` };
    if (localHeadRef) {
      const resolved = await runGit(['rev-parse', '--verify', `${localHeadRef}^{commit}`], { cwd: repoPath, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
      if (!resolved.ok || resolved.out.trim() !== expectedHeadSha) {
        await cleanupStagedTransferRefs(repoPath, localHeadRef, localWipRef);
        return { ok: false, error: 'The unpacked git bundle did not match the expected commit.' };
      }
    }
    return { ok: true, headRef: localHeadRef, wipRef: localWipRef };
  } finally {
    await removeTempDir(tempDir);
  }
}

export async function stageTransferInRepo(
  repoPath: string,
  transfer: { headSha: string; hasWip: boolean; bundleBase64: string | null },
): Promise<StageTransferResult> {
  const transferId = crypto.randomBytes(6).toString('hex');
  await runGit(['fetch', 'origin'], { cwd: repoPath, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });

  let headRef: string | null = null;
  let wipRef: string | null = null;
  if (transfer.bundleBase64 !== null) {
    const unpacked = await unpackBundleIntoRepo(repoPath, transfer.bundleBase64, transferId, transfer.headSha);
    if (!unpacked.ok) return unpacked;
    headRef = unpacked.headRef;
    wipRef = unpacked.wipRef;
  }

  const verified = await runGit(['rev-parse', '--verify', `${transfer.headSha}^{commit}`], { cwd: repoPath, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
  if (!verified.ok) {
    await cleanupStagedTransferRefs(repoPath, headRef, wipRef);
    return { ok: false, error: `Commit ${transfer.headSha.slice(0, 8)} is not on this machine or origin.` };
  }
  if (transfer.hasWip && wipRef === null) {
    await cleanupStagedTransferRefs(repoPath, headRef, wipRef);
    return { ok: false, error: 'The transferred bundle was missing its uncommitted changes.' };
  }
  return { ok: true, headRef, wipRef };
}

export async function applyTransferToWorktree(
  worktreePath: string,
  headSha: string,
  wipRef: string | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const resetHead = await runGit(['reset', '--hard', headSha], { cwd: worktreePath, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
  if (!resetHead.ok) return { ok: false, error: `Could not check out transferred commit: ${resetHead.err}` };
  if (wipRef === null) return { ok: true };
  const checkedOut = await runGit(['read-tree', '--reset', '-u', wipRef], { cwd: worktreePath, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
  if (!checkedOut.ok) return { ok: false, error: `Could not restore uncommitted files: ${checkedOut.err}` };
  const resetIndex = await runGit(['reset', '--mixed', 'HEAD'], { cwd: worktreePath, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
  if (!resetIndex.ok) return { ok: false, error: `Could not unstage restored changes: ${resetIndex.err}` };
  return { ok: true };
}

export async function cleanupStagedTransferRefs(repoPath: string, headRef: string | null, wipRef: string | null): Promise<void> {
  if (headRef) await runGit(['update-ref', '-d', headRef], { cwd: repoPath, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
  if (wipRef) await runGit(['update-ref', '-d', wipRef], { cwd: repoPath, timeoutMs: GIT_TRANSFER_TIMEOUT_MS });
}

async function readChildDirectories(root: string): Promise<string[]> {
  try {
    const entries = await fsp.readdir(root, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name));
  } catch (error) {
    console.warn(`[session-transfer] could not scan repo root ${root}: ${errorMessage(error)}`);
    return [];
  }
}

export async function findLocalRepoForKey(
  repositoryKey: string,
  configuredProjectPaths: readonly string[],
  repoRoots: readonly string[],
): Promise<string | null> {
  const checked = new Set<string>();
  const matchesKey = async (candidate: string): Promise<boolean> => {
    const resolved = path.resolve(candidate);
    if (checked.has(resolved)) return false;
    checked.add(resolved);
    return (await readSessionRepositoryKey(resolved)) === repositoryKey;
  };

  for (const projectPath of configuredProjectPaths) {
    if (await matchesKey(projectPath)) return path.resolve(projectPath);
  }

  const repoName = repositoryKey.split('/').at(-1) ?? '';
  if (repoName.length > 0) {
    for (const root of repoRoots) {
      const directPath = path.join(root, repoName);
      if (await matchesKey(directPath)) return path.resolve(directPath);
    }
  }

  for (const root of repoRoots) {
    for (const candidate of await readChildDirectories(root)) {
      if (await matchesKey(candidate)) return path.resolve(candidate);
    }
  }
  return null;
}
