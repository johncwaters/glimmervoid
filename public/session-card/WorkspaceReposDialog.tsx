import { For, Show, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { errorMessage } from '#shared/text.ts';
import setWorkspaceReposAction, { setWorkspaceReposFailureText } from '../state/actions/set-workspace-repos.ts';
import { requestRepoRootsScan, requestWorkspaceRepos } from '../state/collections/sessions.ts';
import { Checkbox } from '../ui/Checkbox.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import {
  INITIAL_WORKSPACE_REPOS_STATE,
  WORKSPACE_REPOS_HINT,
  failedWorkspaceRepos,
  isWorkspaceRepoChecked,
  loadedWorkspaceRepos,
  toggledWorkspaceRepo,
  workspaceReposDisplayOf,
  workspaceReposSaveRefused,
  workspaceReposSaveStart,
} from './workspace-repos-core.ts';

interface WorkspaceReposDialogProps {
  sessionId: string;
  onClose: () => void;
}

function WorkspaceReposDialog(props: WorkspaceReposDialogProps): JSX.Element {
  const dialogState = createSyncedSignal(INITIAL_WORKSPACE_REPOS_STATE);
  const display = () => workspaceReposDisplayOf(dialogState.read());
  let isMounted = true;

  onSettled(() => {
    Promise.all([requestWorkspaceRepos(props.sessionId), requestRepoRootsScan()])
      .then(([membership, scan]) => { if (isMounted) dialogState.update((state) => loadedWorkspaceRepos(state, membership, scan)); })
      .catch((error: unknown) => { if (isMounted) dialogState.update((state) => failedWorkspaceRepos(state, errorMessage(error))); });
    return () => { isMounted = false; };
  });

  const save = async (): Promise<void> => {
    const start = workspaceReposSaveStart(dialogState.peek());
    dialogState.update(() => start.state);
    if (start.repos === null) return;
    const result = await setWorkspaceReposAction({ id: props.sessionId, repos: start.repos });
    if (!isMounted) return;
    if (result.ok) {
      props.onClose();
      return;
    }
    dialogState.update((state) => workspaceReposSaveRefused(state, setWorkspaceReposFailureText(result.error.message, result.refusedReply)));
  };

  return (
    <Dialog
      title="Workspace repositories"
      message={WORKSPACE_REPOS_HINT}
      confirmLabel="Save"
      canConfirm={display().canSave}
      closeOnConfirm={false}
      defaultAction="cancel"
      onConfirm={() => { void save(); }}
      onClose={() => props.onClose()}
    >
      <fieldset class="dialog-workspace-list" aria-label="Workspace repositories">
        <Show when={display().isLoading}>
          <EmptyState text="Loading repositories." />
        </Show>
        <For each={display().choices}>
          {(choice) => (
            <Checkbox
              label={choice.name}
              value={choice.path}
              checked={isWorkspaceRepoChecked(dialogState.read(), choice.path)}
              onChange={(isChecked) => dialogState.update((state) => toggledWorkspaceRepo(state, choice.path, isChecked))}
            />
          )}
        </For>
      </fieldset>
      <div class="dialog-hint" role="status">{display().statusText}</div>
      <ErrorLine text={display().errorText} />
    </Dialog>
  );
}

export function openWorkspaceReposDialog(sessionId: string): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let disposeIsland = (): void => {};
  const close = (): void => {
    disposeIsland();
    host.remove();
  };
  disposeIsland = mountIsland(host, () => WorkspaceReposDialog({ sessionId, onClose: close }));
}
