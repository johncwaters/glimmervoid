import { onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { pullRequestKeyFromReference } from '#shared/contracts/control-messages.ts';
import { SessionPrChips } from '../github/SessionPrChips.tsx';
import linkSessionPrAction from '../state/actions/link-session-pr.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { TextInput } from '../ui/TextInput.tsx';
import { showSessionActionFailure } from './card-actions.ts';

const REFUSED_REFERENCE_TEXT = 'Enter a github.com pull request URL or owner/repo#number.';

interface LinkPullRequestOptions {
  sessionId: string;
}

function LinkPullRequestDialog(props: LinkPullRequestOptions & { onClose: () => void }): JSX.Element {
  const errorText = createSyncedSignal('');
  let typedReference = '';
  let inputElement: HTMLInputElement | undefined;

  onSettled(() => {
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
    <Dialog title="Pull requests" cancelLabel="Close" confirmLabel="Link" closeOnConfirm={false} defaultAction="autofocus" onConfirm={submitLink} onClose={() => props.onClose()}>
      <SessionPrChips sessionId={props.sessionId} />
      <p class="dialog-message">Link one by pasting a GitHub pull request URL or owner/repo#number.</p>
      <TextInput
        ref={(element) => { inputElement = element; }}
        placeholder="owner/repo#123"
        label="Pull request URL or owner/repo#number"
        onInput={(value) => { typedReference = value; }}
        onKeyDown={submitOnEnter}
      />
      <ErrorLine text={errorText.read()} />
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
