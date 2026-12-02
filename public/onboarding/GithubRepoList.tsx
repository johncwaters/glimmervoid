import { For, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { Checkbox } from '../ui/Checkbox.tsx';
import { cloneJobStatusText } from './clone-jobs.ts';
import type { RepoRootsAdderState } from './repo-roots-adder.ts';
import { selectableSourcesOf, selectionViewOf } from './repo-roots-adder-core.ts';

export function GithubRepoList(props: { state: RepoRootsAdderState }): JSX.Element {
  const rows = createMemo(() => props.state.shownRows());
  const selection = createMemo(() => selectionViewOf(rows(), props.state.selectedSources.read().size));
  return (
    <>
      <div class="repo-roots-adder-select-bar">
        <Checkbox
          label="Select all"
          checked={selection().isAllChecked}
          indeterminate={selection().isAllMixed}
          disabled={selection().isAllDisabled}
          onChange={(isSelected) => props.state.setSelected(selectableSourcesOf(rows()), isSelected)}
        />
        <span class="repo-roots-adder-count" role="status">{selection().countText}</span>
        <Button variant="secondary" label="Clone selected" disabled={selection().countText === ''} onClick={() => { void props.state.cloneSelected(); }} />
      </div>
      <ul class="repo-roots-adder-list">
        <For each={rows()} keyed={(row) => row.source}>
          {(row) => (
            <li class="repo-roots-adder-repo">
              <Checkbox label="" accessibleName={`Select ${row().fullName}`} checked={row().isSelected} disabled={!row().isSelectable} onChange={(isSelected) => props.state.setSelected([row().source], isSelected)} />
              <span class="repo-roots-adder-path">{row().fullName}</span>
              <span class="repo-roots-adder-count">{row().visibilityText}</span>
              <span class="repo-roots-adder-repo-action">
                <Button variant="secondary" label="Clone" ariaLabel={`Clone ${row().fullName}`} disabled={!row().isSelectable} onClick={() => props.state.cloneRepo(row().source)} />
              </span>
              <div class="repo-roots-adder-repo-progress" hidden={row().job === null}>
                <span class="repo-roots-adder-repo-status" data-state={row().job?.state ?? ''}>{cloneJobStatusText(row().job)}</span>
                <Button variant="quiet" label="Cancel" ariaLabel={`Cancel the clone of ${row().fullName}`} hidden={!row().isUnsettled} onClick={() => { void props.state.cancelClone(row().source); }} />
              </div>
            </li>
          )}
        </For>
      </ul>
    </>
  );
}
