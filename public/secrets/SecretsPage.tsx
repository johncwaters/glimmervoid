import { For, Match, Show, Switch, createMemo, onSettled, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { ProjectApprovals } from '#shared/contracts/secrets.ts';
import { cloneValue } from '#shared/settings/registry-core.ts';
import ageFileRemoveAction from '../state/actions/age-file-remove.ts';
import secretRevokeAction from '../state/actions/secret-revoke.ts';
import { secretAgeFileNames, secretApprovalsByProject, watchSecretApprovals } from '../state/collections/secret-approvals.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { SecretRow } from './SecretRow.tsx';

const SECRETS_NOTE = 'Secrets agents may read from your password manager, per project. Revoking one makes the next request ask again.';
const AGE_FILE_NOTE = 'Names whose values Glimmervoid keeps encrypted in the age file on this machine. Removing one deletes its value; an agent that asks again gets a field on its card to type a new one.';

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
  const projects = createMemo(() => approvals.read().projects ?? []);
  const ageFileNames = createMemo(() => approvals.read().ageFileNames);
  return (
    <div class="settings-view-stack">
      <p class="settings-view-section-description">{SECRETS_NOTE}</p>
      <Switch>
        <Match when={approvals.read().projects === null}>
          <p class="settings-view-setting-description">Waiting for the server to list approvals.</p>
        </Match>
        <Match when={projects().length === 0}>
          <p class="settings-view-setting-description">No approvals yet. An agent that runs glimmervoid need asks on its session card first.</p>
        </Match>
      </Switch>
      <For each={projects()} keyed={(row) => row.project}>
        {(row) => (
          <>
            <h2 class="settings-view-subsection-title">{row().project}</h2>
            <For each={row().approvals} keyed={(approval) => approval.name}>
              {(approval) => (
                <SecretRow
                  name={approval().name}
                  description={approval().isAllowed ? 'Always allowed' : 'Denied'}
                  label="Revoke"
                  action="secret-revoke"
                  onPress={() => { void secretRevokeAction({ project: row().project, name: approval().name }); }}
                />
              )}
            </For>
          </>
        )}
      </For>
      <Show when={approvals.read().projects !== null && ageFileNames().length > 0}>
        <h2 class="settings-view-subsection-title">Age file</h2>
        <p class="settings-view-setting-description">{AGE_FILE_NOTE}</p>
        <For each={ageFileNames()}>
          {(name) => <SecretRow name={name} description="Saved in the age file" label="Remove" action="age-file-remove" onPress={() => { void ageFileRemoveAction({ name }); }} />}
        </For>
      </Show>
    </div>
  );
}
