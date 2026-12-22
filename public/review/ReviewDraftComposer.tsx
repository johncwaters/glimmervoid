import { createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { TextArea } from '../ui/TextInput.tsx';
import { composerKeyActionOf } from './review-reader-core.ts';
import type { ReviewDraftAnchor } from './review-reader-core.ts';
import { sendReviewRequest } from './review-store.ts';

export function ReviewDraftComposer(props: {
  anchor: () => ReviewDraftAnchor | null;
  sessionId: () => string | null;
  errorText: () => string;
  onError: (message: string) => void;
  onCancel: () => void;
  textRef: (element: HTMLTextAreaElement) => void;
}): JSX.Element {
  let textElement: HTMLTextAreaElement | undefined;
  const [sendPhase, setSendPhase] = createSignal<'idle' | 'sending'>('idle');

  const send = (): void => {
    const anchor = props.anchor();
    const sessionId = props.sessionId();
    const text = textElement?.value.trim() ?? '';
    if (!anchor || !sessionId || text === '') return;
    setSendPhase('sending');
    props.onError('');
    void sendReviewRequest('review-send-comment', {
      id: sessionId,
      path: anchor.path,
      side: anchor.side,
      line: anchor.line,
      lineText: anchor.lineText,
      text,
    }).then((error) => {
      setSendPhase('idle');
      if (error) {
        props.onError(error);
        return;
      }
      if (textElement) textElement.value = '';
      if (props.anchor() === anchor) props.onCancel();
    });
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    const keyAction = composerKeyActionOf(event.key, event.ctrlKey || event.metaKey);
    if (!keyAction) return;
    event.preventDefault();
    if (keyAction === 'cancel') {
      props.onCancel();
      return;
    }
    send();
  };

  return (
    <>
      <p class="review-composer-label">{`Comment on line ${props.anchor()?.line ?? 0} for the agent`}</p>
      <TextArea
        ref={(element) => {
          textElement = element;
          props.textRef(element);
        }}
        rows={3}
        label="Comment for the agent"
        onKeyDown={onKeyDown}
      />
      <div class="review-thread-actions">
        <Button variant="secondary" size="small" label="Cancel" onClick={() => props.onCancel()} />
        <Button variant="primary" size="small" label="Send" disabled={sendPhase() === 'sending'} onClick={send} />
        <ErrorLine text={props.errorText()} />
      </div>
    </>
  );
}
