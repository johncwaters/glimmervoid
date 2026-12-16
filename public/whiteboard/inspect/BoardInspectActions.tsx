import { Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { Element as BoardElement } from '#shared/contracts/whiteboard.ts';
import { Button } from '../../ui/Button.tsx';
import { actionSlugOf } from '../board-inspect-core.ts';
import type { SelectionActions } from '../board-inspect-core.ts';

interface BoardInspectActionsProps {
  selected: readonly BoardElement[];
  actions: SelectionActions;
}

export function BoardInspectActions(props: BoardInspectActionsProps): JSX.Element {
  const selectedBoxes = createMemo(() => props.selected.filter((element) => element.kind === 'box'));
  const soleBoxId = createMemo(() => (props.selected.length === 1 && selectedBoxes().length === 1 ? selectedBoxes()[0]?.id ?? null : null));

  return (
    <div class="wb-inspect-actions">
      <Show when={soleBoxId()}>
        {(boxId) => (
          <Button
            ref={(buttonElement) => { buttonElement.dataset.field = 'add-note'; }}
            variant="quiet"
            size="small"
            label="Add note"
            action={actionSlugOf('Add note')}
            onClick={() => props.actions.addNoteOn(boxId())}
          />
        )}
      </Show>
      <Show when={selectedBoxes().length > 0}>
        <Button
          ref={(buttonElement) => { buttonElement.dataset.field = 'add-frame'; }}
          variant="quiet"
          size="small"
          label="Frame"
          ariaLabel={selectedBoxes().length === 1 ? 'Frame this box' : 'Frame selected boxes'}
          action={actionSlugOf('Frame')}
          onClick={() => props.actions.frameSelectedBoxes()}
        />
      </Show>
      <Show when={selectedBoxes().length > 1}>
        <Button
          ref={(buttonElement) => { buttonElement.dataset.field = 'add-stack'; }}
          variant="quiet"
          size="small"
          label="Stack"
          ariaLabel="Stack selected boxes"
          action={actionSlugOf('Stack')}
          onClick={() => props.actions.stackSelectedBoxes()}
        />
      </Show>
      <Button
        variant="danger"
        size="small"
        label="Delete"
        action="delete-selection"
        class="wb-inspect-delete"
        onClick={() => props.actions.removeSelected()}
      />
    </div>
  );
}
