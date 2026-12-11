import { For, Match, Show, Switch, createMemo, createSignal, onSettled, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { ProjectApprovals } from '#shared/contracts/secrets.ts';
import { cloneValue } from '#shared/settings/registry-core.ts';
import ageFileRemoveAction from '../state/actions/age-file-remove.ts';
import ageFileUpdateAction from '../state/actions/age-file-update.ts';
import secretRevokeAction from '../state/actions/secret-revoke.ts';
import { secretAgeFileNames, secretApprovalsByProject, watchSecretApprovals } from '../state/collections/secret-approvals.ts';
import { Button } from '../ui/Button.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { TextInput } from '../ui/TextInput.tsx';
import { SecretRow } from './SecretRow.tsx';

const SECRETS_NOTE = 'Secrets agents may read from your password manager, per project. Revoking one makes the next request ask again.';
const AGE_FILE_NOTE = 'Names whose values Glimmervoid keeps encrypted in the age file on this machine. Update replaces a value and rewrites it into every env file Glimmervoid wrote it to; Remove deletes it.';
const UPDATE_NOTE = 'The new value replaces the saved one, and every .env.local Glimmervoid wrote this name into gets it. Surrounding spaces and line breaks are dropped.';

function AgeFileUpdateDialog(props: { name: string; onClose: () => void }): JSX.Element {
  const [typedValue, setTypedValue] = createSignal('');
  const [isSaving, setIsSaving] = createSignal(false);
  const canSave = () => typedValue().trim() !== '' && !isSaving();
  const save = async (): Promise<void> => {
    if (!canSave()) return;
    const value = typedValue().trim();
    setIsSaving(true);
    await ageFileUpdateAction({ name: props.name, value });
    setIsSaving(false);
    props.onClose();
  };
  return (
    <Dialog
      title={`Update ${props.name}`}
      message={UPDATE_NOTE}
      confirmLabel="Save"
      confirmAction="age-file-update"
      canConfirm={canSave()}
      closeOnConfirm={false}
      defaultAction="autofocus"
      onConfirm={() => { void save(); }}
      onClose={() => props.onClose()}
    >
      <TextInput
        type="password"
        label="New value"
        onInput={(value) => setTypedValue(value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.isComposing) void save();
        }}
      />
    </Dialog>
  );
}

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
  const [updatingName, setUpdatingName] = createSignal<string | null>(null);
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
                <SecretRow name={approval().name} description={approval().isAllowed ? 'Always allowed' : 'Denied'}>
                  <Button variant="secondary" label="Revoke" action="secret-revoke" onClick={() => { void secretRevokeAction({ project: row().project, name: approval().name }); }} />
                </SecretRow>
              )}
            </For>
          </>
        )}
      </For>
      <Show when={approvals.read().projects !== null && ageFileNames().length > 0}>
        <h2 class="settings-view-subsection-title">Age file</h2>
        <p class="settings-view-setting-description">{AGE_FILE_NOTE}</p>
        <For each={ageFileNames()}>
          {(name) => (
            <SecretRow name={name} description="Saved in the age file">
              <Button variant="secondary" label="Update" action="age-file-update-open" onClick={() => setUpdatingName(name)} />
              <Button variant="secondary" label="Remove" action="age-file-remove" onClick={() => { void ageFileRemoveAction({ name }); }} />
            </SecretRow>
          )}
        </For>
      </Show>
      <Show when={updatingName()}>
        {(name) => <AgeFileUpdateDialog name={name()} onClose={() => setUpdatingName(null)} />}
      </Show>
    </div>
  );
}
