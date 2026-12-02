import type { RepositoryCloneJob } from '#shared/contracts/control/settings-messages.ts';
import type { GithubConnection } from '#shared/contracts/watcher-link.ts';

const TRAILING_SEPARATORS_RE = /(.)[\\/]+$/;

export type RepoRow = {
  source: string;
  fullName: string;
  visibilityText: string;
  job: RepositoryCloneJob | null;
  isUnsettled: boolean;
  isSelectable: boolean;
  isSelected: boolean;
};

type RepoRowsInput = {
  repos: readonly { fullName: string; cloneUrl: string; isPrivate: boolean }[];
  filterText: string;
  jobs: readonly RepositoryCloneJob[];
  selectedSources: ReadonlySet<string>;
  isUnsettled: (job: RepositoryCloneJob | null) => boolean;
};

export function withoutTrailingSeparators(path: string): string {
  return path.replace(TRAILING_SEPARATORS_RE, '$1');
}

export function isBlank(value: string): boolean {
  return value.trim() === '';
}

export function valueToSubmit(key: string, value: string): string | null {
  return key === 'Enter' && !isBlank(value) ? value.trim() : null;
}

export function jobOfSource(jobs: readonly RepositoryCloneJob[], source: string | null): RepositoryCloneJob | null {
  return jobs.find((job) => job.source === source) ?? null;
}

export function repoRowsOf({ repos, filterText, jobs, selectedSources, isUnsettled }: RepoRowsInput): RepoRow[] {
  const needle = filterText.trim().toLowerCase();
  const jobBySource = new Map(jobs.map((job) => [job.source, job]));
  return repos.filter((repo) => repo.fullName.toLowerCase().includes(needle)).map((repo) => {
    const job = jobBySource.get(repo.cloneUrl) ?? null;
    return {
      source: repo.cloneUrl,
      fullName: repo.fullName,
      visibilityText: repo.isPrivate ? 'private' : '',
      job,
      isUnsettled: isUnsettled(job),
      isSelectable: !isUnsettled(job) && job?.state !== 'done',
      isSelected: selectedSources.has(repo.cloneUrl),
    };
  });
}

export function selectableSourcesOf(rows: readonly RepoRow[]): string[] {
  return rows.filter((row) => row.isSelectable).map((row) => row.source);
}

export function selectionViewOf(rows: readonly RepoRow[], selectedCount: number) {
  const selectableCount = selectableSourcesOf(rows).length;
  const selectedRowCount = rows.filter((row) => row.isSelectable && row.isSelected).length;
  return {
    isAllDisabled: selectableCount === 0,
    isAllChecked: selectableCount > 0 && selectedRowCount === selectableCount,
    isAllMixed: selectedRowCount > 0 && selectedRowCount < selectableCount,
    countText: selectedCount === 0 ? '' : `${selectedCount} selected`,
  };
}

export function reachedAccountsKey(connection: GithubConnection | null): string {
  return connection?.state === 'connected' ? `${connection.login}: ${connection.accounts.join(',')}` : connection?.state ?? '';
}
