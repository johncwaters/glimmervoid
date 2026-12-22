import { For, Show, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { clock } from '#shared/clock.ts';
import type { ReviewComment } from '#shared/contracts/review-state.ts';
import { Button } from '../ui/Button.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { sendReviewRequest } from './review-store.ts';

export function ReviewCommentThread(props: { sessionId: string; comment: ReviewComment; isOutdated: boolean }): JSX.Element {
  const [resolveState, setResolveState] = createSignal<{ phase: 'idle' | 'resolving'; error: string }>({ phase: 'idle', error: '' });

  const resolve = (): void => {
    setResolveState({ phase: 'resolving', error: '' });
    void sendReviewRequest('review-resolve-comment', { id: props.sessionId, commentId: props.comment.id }).then((error) => {
      setResolveState({ phase: 'idle', error: error ?? '' });
    });
  };

  return (
    <>
      <p class="review-thread-meta">
        <span class="review-thread-sent">{`You, sent ${clock.format(props.comment.sentAt, 'short-time')} on line ${props.comment.line}`}</span>
        <Show when={props.isOutdated}><span class="review-thread-tag">outdated</span></Show>
        <Show when={props.comment.status === 'resolved'}>
          <span class="review-thread-tag">{props.comment.resolvedBy === 'agent' ? 'resolved by the agent' : 'resolved'}</span>
        </Show>
      </p>
      <p class="review-thread-text">{props.comment.text}</p>
      <For each={props.comment.replies}>
        {(reply) => (
          <div class="review-thread-reply">
            <span class="review-thread-author">Agent</span>
            <p class="review-thread-text">{reply.text}</p>
          </div>
        )}
      </For>
      <Show when={props.comment.status !== 'resolved'}>
        <div class="review-thread-actions">
          <Button variant="secondary" size="small" label="Resolve" disabled={resolveState().phase === 'resolving'} onClick={resolve} />
          <ErrorLine text={resolveState().error} />
        </div>
      </Show>
    </>
  );
}
