import type { RepositoryCloneJob } from '#shared/contracts/control/settings-messages.ts';
import { STATES } from '#shared/states.ts';

function trailingSegment(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return (parts.at(-1) ?? '').toLowerCase();
}

function matchesSessionPath(job: RepositoryCloneJob, sessionPath: string): boolean {
  if (job.path !== undefined) return job.path === sessionPath;
  if (job.state !== 'queued') return false;
  const repoSegment = trailingSegment(job.name);
  return repoSegment !== '' && repoSegment === trailingSegment(sessionPath);
}

export function cloneOverlayTextFor(
  state: string,
  sessionPath: string,
  jobs: readonly RepositoryCloneJob[],
): string | null {
  if (state !== STATES.INITIALIZING || sessionPath === '') return null;
  const active = jobs.find((job) => (job.state === 'queued' || job.state === 'cloning') && matchesSessionPath(job, sessionPath));
  if (!active) return null;
  const detail = active.state === 'queued' ? 'Queued' : (active.progress || 'Starting');
  return `Cloning ${active.name}: ${detail}`;
}
