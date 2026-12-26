import type { JSX } from '@solidjs/web';
import { Show, createContext, createEffect, createSignal, onCleanup, useContext } from 'solid-js';
import type { DisplayReplyKind, SessionDisplay } from '#shared/contracts/session-displays.ts';
import sessionDisplayReplyDeliverAction from '../state/actions/session-display-reply-deliver.ts';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import type { DisplayReplyState } from './display-pane-core.ts';
import { INITIAL_REPLY_STATE, choiceOptionForDigitKey, displayHasInteractiveOptions, reduceReplyState } from './display-pane-core.ts';

interface DisplayReplyPayload {
  kind: DisplayReplyKind;
  index?: number;
  label?: string;
}

interface DisplayReplyBridge {
  state: () => DisplayReplyState;
  send: (payload: DisplayReplyPayload) => void;
}

const DisplayReplyContext = createContext<DisplayReplyBridge | null>(null);

export function useDisplayReply(): DisplayReplyBridge | null {
  return useContext(DisplayReplyContext);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tagName = target.tagName.toLowerCase();
  return tagName === 'input' || tagName === 'textarea' || tagName === 'select';
}

interface DisplayReplyShellProps {
  sessionId: string | null;
  display: SessionDisplay;
  children: JSX.Element;
}

export function DisplayReplyShell(props: DisplayReplyShellProps): JSX.Element {
  const [replyState, setReplyState] = createSignal<DisplayReplyState>(INITIAL_REPLY_STATE);
  let deliveryGeneration = 0;

  const reset = (): void => {
    deliveryGeneration += 1;
    setReplyState(reduceReplyState(replyState(), { type: 'reset' }));
  };

  createEffect(() => `${props.sessionId ?? ''}:${props.display.postedAt}`, () => reset(), { defer: true });

  const send = (payload: DisplayReplyPayload): void => {
    const sessionId = props.sessionId;
    if (sessionId === null || replyState().phase === 'delivering') return;
    const generation = ++deliveryGeneration;
    setReplyState(reduceReplyState(replyState(), { type: 'submit' }));
    sessionDisplayReplyDeliverAction({ sessionId, ...payload }).then(
      (outcome) => {
        if (generation !== deliveryGeneration) return;
        setReplyState(reduceReplyState(replyState(), outcome.ok ? { type: 'delivered' } : { type: 'failed', error: outcome.cause || 'Could not deliver the Display reply.' }));
      },
      () => {
        if (generation === deliveryGeneration) setReplyState(reduceReplyState(replyState(), { type: 'failed', error: 'Could not deliver the Display reply.' }));
      },
    );
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey || isEditableTarget(event.target)) return;
    const pickedChoice = choiceOptionForDigitKey(props.display, event.key);
    if (pickedChoice === null) return;
    event.preventDefault();
    send({ kind: 'choice', index: pickedChoice.index, label: pickedChoice.label });
  };

  const isDelivering = () => replyState().phase === 'delivering';
  const showNeither = () => displayHasInteractiveOptions(props.display);

  let detachKeyListener: (() => void) | null = null;
  onCleanup(() => { detachKeyListener?.(); detachKeyListener = null; });
  const attachKeyListener = (host: HTMLElement): void => {
    detachKeyListener?.();
    host.addEventListener('keydown', onKeyDown);
    detachKeyListener = () => host.removeEventListener('keydown', onKeyDown);
  };

  return (
    <DisplayReplyContext value={{ state: replyState, send }}>
      <div class="display-reply-shell" tabindex={-1} ref={attachKeyListener}>
        {props.children}
        <section class="display-reply-bar" aria-label="Display feedback">
          <div class="display-reply-actions">
            <Show when={showNeither()}>
              <Button variant="secondary" size="small" label="Neither" action="display-reply-neither" disabled={isDelivering()} onClick={() => send({ kind: 'neither' })} />
            </Show>
            <Button variant="secondary" size="small" label="Diagnose" action="display-reply-diagnose" disabled={isDelivering()} onClick={() => send({ kind: 'diagnose' })} />
            <Button variant="secondary" size="small" label="Pivot" action="display-reply-pivot" disabled={isDelivering()} onClick={() => send({ kind: 'pivot' })} />
          </div>
          <p class="display-picker-status" hidden={!isDelivering()}>Delivering to session</p>
          <ErrorLine text={replyState().error} />
        </section>
      </div>
    </DisplayReplyContext>
  );
}
