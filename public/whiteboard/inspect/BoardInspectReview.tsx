import { For, Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { Board, Element as BoardElement } from '#shared/contracts/whiteboard.ts';
import { refsOfElement } from '#shared/whiteboard-anchor-core.ts';
import { Button } from '../../ui/Button.tsx';
import { actionSlugOf } from '../board-inspect-core.ts';

interface BoardInspectReviewProps {
  board: Board;
  element: BoardElement;
  openRef: (ref: string) => void;
}

export function BoardInspectReview(props: BoardInspectReviewProps): JSX.Element {
  const refs = createMemo(() => refsOfElement(props.element));
  const hasCodeSession = () => props.board.codeSessionId !== null;

  return (
    <div class="wb-inspect-review">
      <Show when={refs().length > 0}>
        <h3 class="wb-inspect-heading">In review</h3>
        <For each={refs()} keyed={false}>
          {(ref, index) => (
            <div class="wb-inspect-row wb-inspect-review-row">
              <code class="wb-inspect-ref">{ref()}</code>
              <Button
                ref={(buttonElement) => { buttonElement.dataset.field = `review-${index}`; }}
                variant="quiet"
                size="small"
                label="Open in review"
                ariaLabel={`Open ${ref()} in review`}
                action={actionSlugOf('Open in review')}
                disabled={!hasCodeSession()}
                onClick={() => props.openRef(ref())}
              />
            </div>
          )}
        </For>
        <Show when={!hasCodeSession()}>
          <p class="wb-inspect-hint">Set the board code session to open refs in review.</p>
        </Show>
      </Show>
    </div>
  );
}
