import { onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { pullRequestKeyFromReference } from '#shared/contracts/control-messages.ts';
import linkSessionPrAction from '../state/actions/link-session-pr.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { TextInput } from '../ui/TextInput.tsx';
import { showSessionActionFailure } from './card-actions.ts';

const REFUSED_REFERENCE_TEXT = 'Enter a github.com pull request URL or owner/repo#number.';

interface LinkPullRequestOptions {
  sessionId: string;
  paintLinkedPrs: (list: HTMLElement) => void;
}

function LinkPullRequestDialog(props: LinkPullRequestOptions & { onClose: () => void }): JSX.Element {
  const errorText = createSyncedSignal('');
  let typedReference = '';
  let inputElement: HTMLInputElement | undefined;
  let listElement: HTMLUListElement | undefined;

  onSettled(() => {
    if (listElement) props.paintLinkedPrs(listElement);
    requestAnimationFrame(() => inputElement?.focus());
  });

  const submitLink = (): void => {
    const pullRequestKey = pullRequestKeyFromReference(typedReference);
    if (!pullRequestKey) {
      errorText.update(REFUSED_REFERENCE_TEXT);
      return;
    }
    void showSessionActionFailure(props.sessionId, linkSessionPrAction({ id: props.sessionId, key: pullRequestKey }));
    props.onClose();
  };

  const submitOnEnter = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    submitLink();
  };

  return (
    <Dialog title="Pull requests" cancelLabel="Done" confirmLabel="Link" closeOnConfirm={false} defaultAction="autofocus" onConfirm={submitLink} onClose={() => props.onClose()}>
      <ul ref={(element) => { listElement = element; }} class="linked-pr-rows" aria-label="Linked pull requests" />
      <p class="dialog-message">Link one by pasting a GitHub pull request URL or owner/repo#number.</p>
      <TextInput
        ref={(element) => { inputElement = element; }}
        placeholder="owner/repo#123"
        label="Pull request URL or owner/repo#number"
        onInput={(value) => { typedReference = value; }}
        onKeyDown={submitOnEnter}
      />
      <div class="dialog-error" role="alert">{errorText.read()}</div>
    </Dialog>
  );
}

export function showLinkPullRequestDialog(options: LinkPullRequestOptions): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let disposeIsland = (): void => {};
  const close = (): void => {
    disposeIsland();
    host.remove();
  };
  disposeIsland = mountIsland(host, () => LinkPullRequestDialog({ ...options, onClose: close }));
}
