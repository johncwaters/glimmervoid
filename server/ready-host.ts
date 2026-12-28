import os from 'node:os';

import type { CommitSigningStatus, GitIdentity } from '../shared/contracts/commit-signing.ts';
import type { HostReady } from '../shared/contracts/host-ready.ts';
import type { GithubConnection } from '../shared/contracts/watcher-link.ts';
import { hostReadyOf, parseGhAuthStatusJson } from './core/ready-host-core.ts';
import type { GhStatus } from './core/ready-host-core.ts';
import { runGh, runGit } from './git/git-exec.ts';

const PROBE_TIMEOUT_MS = 5000;

async function globalGitSetting(name: string): Promise<string | null> {
  const read = await runGit(['config', '--global', '--get', name], { cwd: os.homedir(), timeoutMs: PROBE_TIMEOUT_MS });
  return read.ok ? read.out.trim() || null : null;
}

async function ownGitIdentity(): Promise<GitIdentity | null> {
  const [name, email] = await Promise.all([globalGitSetting('user.name'), globalGitSetting('user.email')]);
  return name !== null && email !== null ? { name, email } : null;
}

async function isGhSignedInFallback(): Promise<boolean> {
  const ownToken = await runGh(['auth', 'token'], { timeoutMs: PROBE_TIMEOUT_MS });
  if (ownToken.ok && ownToken.out.trim() !== '') return true;
  return (await runGh(['auth', 'status', '--no-refresh', '--hostname', 'github.com'], { timeoutMs: PROBE_TIMEOUT_MS })).ok;
}

async function ghStatusOf(ghShimDir: string | null, connectedLogin: string | null): Promise<GhStatus> {
  if (!(await runGh(['--version'], { timeoutMs: PROBE_TIMEOUT_MS })).ok) return { kind: 'missing' };
  const jsonProbe = await runGh(['auth', 'status', '--no-refresh', '--json', 'hosts'], { timeoutMs: PROBE_TIMEOUT_MS });
  const parsedAccounts = parseGhAuthStatusJson(jsonProbe.out);
  if (parsedAccounts !== null) {
    if (parsedAccounts.length > 0) return { kind: 'signed-in', accounts: parsedAccounts };
    return ghShimDir !== null && connectedLogin !== null ? { kind: 'wrapped' } : { kind: 'signed-out' };
  }
  if (await isGhSignedInFallback()) return { kind: 'signed-in', accounts: [] };
  return ghShimDir !== null && connectedLogin !== null ? { kind: 'wrapped' } : { kind: 'signed-out' };
}

function createHostReady({ githubConnection, commitSigningStatus, ghShimDir }: {
  githubConnection: () => Promise<GithubConnection | null>;
  commitSigningStatus: () => Promise<CommitSigningStatus>;
  ghShimDir: string | null;
}): { read: () => Promise<HostReady> } {
  async function read(): Promise<HostReady> {
    const connection = await githubConnection().catch(() => null);
    const connectedLogin = connection?.state === 'connected' ? connection.login : null;
    const connectedAccounts = connection?.state === 'connected' ? connection.accounts : [];
    const pendingLogin = connection?.state === 'needs-install' ? connection.login : null;
    const [signing, ownIdentity, gh] = await Promise.all([
      commitSigningStatus().catch(() => null),
      ownGitIdentity(),
      ghStatusOf(ghShimDir, connectedLogin),
    ]);
    return hostReadyOf({ connectedLogin, connectedAccounts, pendingLogin, githubState: connection?.state ?? null, signing, ownIdentity, gh });
  }

  return { read };
}

export { createHostReady };
export type HostReadyReader = ReturnType<typeof createHostReady>;
