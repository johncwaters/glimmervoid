import type { RepositoryCloneJob } from '#shared/contracts/control/settings-messages.ts';
import type { ServerMessageOf } from '#shared/contracts/control-messages.ts';
import { sendControlRequest } from '../control-ws.ts';
import { unknownOutcomeText } from '../updates-view-core.ts';
import cancelRepositoryCloneAction from '../state/actions/cancel-repository-clone.ts';
import startRepositoryClonesAction from '../state/actions/start-repository-clones.ts';
import { repositoryCloneJobs, watchRepositoryClones } from '../state/collections/repository-clones.ts';
import type { ActionFailure } from '../state/define-action.ts';

export type GithubRepo = ServerMessageOf<'github-repos-listed'>['repos'][number];
type GithubRepoListing = { kind: 'listed'; repos: GithubRepo[] } | { kind: 'unreachable' } | { kind: 'failed'; error: string };

const GITHUB_LIST_REPLY_TIMEOUT_MS = 90_000;

const cloneJobsSettledListeners = new Set<() => void>();
let wereCloneJobsUnsettled = false;

watchRepositoryClones(() => {
  const wereUnsettled = wereCloneJobsUnsettled;
  wereCloneJobsUnsettled = hasUnsettledCloneJobs();
  if (!wereUnsettled || wereCloneJobsUnsettled) return;
  for (const listener of cloneJobsSettledListeners) listener();
});

export function isCloneJobUnsettled(job: RepositoryCloneJob | null): boolean {
  return job?.state === 'queued' || job?.state === 'cloning';
}

export function cloneJobOf(source: string): RepositoryCloneJob | null {
  return repositoryCloneJobs().find((job) => job.source === source) ?? null;
}

export function clonedSources(): string[] {
  return repositoryCloneJobs().filter((job) => job.state === 'done').map((job) => job.source);
}

export function hasUnsettledCloneJobs(): boolean {
  return repositoryCloneJobs().some(isCloneJobUnsettled);
}

export function onCloneJobsChanged(listener: () => void): () => void {
  return watchRepositoryClones(listener);
}

export function onCloneJobsSettled(listener: () => void) {
  cloneJobsSettledListeners.add(listener);
}

export function cloneJobStatusText(job: RepositoryCloneJob | null): string {
  if (job === null) return '';
  if (job.state === 'queued') return 'Queued';
  if (job.state === 'cloning') return job.progress || 'Starting';
  if (job.state === 'done') return 'Cloned';
  if (job.state === 'cancelled') return 'Cancelled';
  return job.error ?? 'The clone failed.';
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function requestGithubRepos(): Promise<GithubRepoListing> {
  const reply = await sendControlRequest('list-github-repos', {}, { timeoutMs: GITHUB_LIST_REPLY_TIMEOUT_MS }).catch((error: unknown) => errorText(error));
  if (typeof reply === 'string') return { kind: 'failed', error: `Could not list your GitHub repositories: ${reply}` };
  if (reply.type !== 'github-repos-listed') return { kind: 'failed', error: 'Could not list your GitHub repositories: the server gave no answer' };
  if (reply.source === 'none') return { kind: 'unreachable' };
  if (reply.error) return { kind: 'failed', error: reply.error };
  return { kind: 'listed', repos: reply.repos };
}

function cloneFailureText(prefix: string, failure: ActionFailure): string {
  const reply = failure.refusedReply;
  if (reply === null) return unknownOutcomeText(failure) ?? `${prefix}: ${failure.cause}`;
  if (reply.type !== 'repository-clones-result') return `${prefix}: the server gave no answer`;
  return reply.error ?? `${prefix}: the server gave no answer`;
}

export async function requestRepositoryClones(sources: readonly string[], options?: { fullHistory?: boolean }): Promise<string | null> {
  const describeFailure = (failure: ActionFailure): string => cloneFailureText('Could not start the clone', failure);
  const outcome = await startRepositoryClonesAction({ sources, fullHistory: options?.fullHistory, describeFailure });
  return outcome.ok ? null : describeFailure(outcome);
}

export async function cancelRepositoryClone(source: string): Promise<string | null> {
  const describeFailure = (failure: ActionFailure): string => unknownOutcomeText(failure) ?? `Could not cancel the clone: ${failure.cause}`;
  const outcome = await cancelRepositoryCloneAction({ source, describeFailure });
  return outcome.ok ? null : describeFailure(outcome);
}
