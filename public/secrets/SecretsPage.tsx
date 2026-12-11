import { Match, Show, Switch, createMemo, createSignal, onSettled, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { ProjectApprovals } from '#shared/contracts/secrets.ts';
import { cloneValue } from '#shared/settings/registry-core.ts';
import { secretAgeFileNames, secretApprovalsByProject, watchSecretApprovals } from '../state/collections/secret-approvals.ts';
import { EmptyState } from '../ui/EmptyState.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { AgeFileUpdateDialog } from './AgeFileUpdateDialog.tsx';
import { SecretDetail } from './SecretDetail.tsx';
import { SecretList } from './SecretList.tsx';
import { chosenVaultSource, watchVaultSource } from './vault-source.ts';
import { filteredEntries, pickedEntry, secretEntriesOf } from './vault-secrets-core.ts';
import './vault-page.css';

function approvalsSnapshot(): { projects: ProjectApprovals[] | null; ageFileNames: string[] } {
  return cloneValue({ projects: secretApprovalsByProject(), ageFileNames: secretAgeFileNames() }) as { projects: ProjectApprovals[] | null; ageFileNames: string[] };
}

export function SecretsPage(): JSX.Element {
  const approvals = createSyncedSignal(untrack(approvalsSnapshot));
  onSettled(() => {
    const stopWatching = watchSecretApprovals(() => { approvals.update(approvalsSnapshot()); });
    approvals.update(approvalsSnapshot());
    return stopWatching;
  });
  const source = createSyncedSignal(untrack(chosenVaultSource));
  onSettled(() => watchVaultSource((current) => { source.update(current); }));
  const entries = createMemo(() => secretEntriesOf(approvals.read().projects ?? [], approvals.read().ageFileNames));
  const [filterText, setFilterText] = createSignal('');
  const [chosenName, setChosenName] = createSignal<string | null>(null);
  const [updatingName, setUpdatingName] = createSignal<string | null>(null);
  const shownEntries = createMemo(() => filteredEntries(entries(), filterText()));
  const picked = createMemo(() => pickedEntry(shownEntries(), chosenName()));
  return (
    <div class="vault-secrets">
      <Switch>
        <Match when={approvals.read().projects === null}>
          <div class="vault-pane vault-pane-empty"><p class="vault-meta">Waiting for the server to list secrets.</p></div>
        </Match>
        <Match when={entries().length === 0}>
          <div class="vault-pane vault-pane-empty">
            <EmptyState variant="centered" title="No secrets yet" text="An agent asks for one by name with glimmervoid need. Its session card asks you to type the value or allow it, and it shows up here." />
          </div>
        </Match>
        <Match when={entries().length > 0}>
          <div class="vault-pane">
            <SecretList entries={shownEntries()} pickedName={picked()?.name ?? null} onPick={setChosenName} onFilter={setFilterText} />
            <Show when={picked()} fallback={<div class="vault-detail" />}>
              {(entry) => <SecretDetail entry={entry()} source={source.read()} onUpdate={setUpdatingName} />}
            </Show>
          </div>
        </Match>
      </Switch>
      <Show when={updatingName()}>
        {(name) => <AgeFileUpdateDialog name={name()} onClose={() => setUpdatingName(null)} />}
      </Show>
    </div>
  );
}
