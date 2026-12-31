import { DEFAULT_AGENT_ID } from '../../../session/adapters/index.ts';
import { resolveNewSessionAccount } from '../../../session/core/agent-account-core.ts';
import type { ClientMessageOf } from '../../../shared/contracts/index.ts';
import type { GlimmervoidConfig } from '../../config-store.ts';
import { cloneJobNameOf } from '../../../shared/repository-clone-name.ts';
import type { CloneJobs } from '../../control-handlers.ts';
import { parseRepositorySource } from '../../core/repository-source-core.ts';
import { isExistingDirectory } from '../control-context.ts';

type AddSessionRequest = ClientMessageOf<'add-session'>;

type PreparedCloneAddSession =
  | { ok: true; request: AddSessionRequest; startClone: (() => Promise<string | null>) | null }
  | { ok: false; error: string };

function hasActiveCloneFor(cloneJobs: CloneJobs, canonicalName: string, targetPath: string): boolean {
  return cloneJobs.list().some((job) => (
    (job.state === 'queued' || job.state === 'cloning')
    && (job.name === canonicalName || job.path === targetPath)
  ));
}

export async function prepareCloneAddSession(
  request: AddSessionRequest,
  cloneJobs: CloneJobs | null,
): Promise<PreparedCloneAddSession> {
  const rawCloneUrl = typeof request.cloneUrl === 'string' ? request.cloneUrl.trim() : '';
  if (!rawCloneUrl || (request.path || '').trim() !== '') {
    return { ok: true, request: { ...request, cloneUrl: undefined }, startClone: null };
  }
  if (request.repos) {
    return { ok: false, error: 'Cloning a repository cannot be combined with a multi-repository workspace.' };
  }
  if (!cloneJobs) {
    return { ok: false, error: 'Repository cloning is unavailable on this host.' };
  }
  const parsed = parseRepositorySource(rawCloneUrl);
  if (!parsed.ok) return parsed;
  const target = await cloneJobs.targetPathFor(rawCloneUrl);
  if (!target.ok) return target;
  if (isExistingDirectory(target.path)) {
    return { ok: true, request: { ...request, path: target.path, cloneUrl: undefined }, startClone: null };
  }
  const canonicalName = cloneJobNameOf(parsed.url);
  const startClone = async (): Promise<string | null> => {
    await cloneJobs.forgetMissingFolders();
    if (isExistingDirectory(target.path) || hasActiveCloneFor(cloneJobs, canonicalName, target.path)) return null;
    return cloneJobs.start([rawCloneUrl]);
  };
  return { ok: true, request: { ...request, path: target.path, cloneUrl: rawCloneUrl }, startClone };
}

export function needsExistingProjectFolder(request: Pick<AddSessionRequest, 'repos' | 'cloneUrl'>): boolean {
  return !request.repos && !request.cloneUrl;
}

export function preCloneAccountRefusal(request: AddSessionRequest, config: GlimmervoidConfig): { error: string } | null {
  const agentId = (typeof request.agent === 'string' ? request.agent.trim() : '') || DEFAULT_AGENT_ID;
  const resolved = resolveNewSessionAccount({
    accounts: config.agentAccounts ?? [],
    defaults: config.agentAccountDefaults ?? {},
    requestedAccountId: request.accountId,
    agentId,
  });
  return 'refusal' in resolved ? { error: resolved.refusal } : null;
}
