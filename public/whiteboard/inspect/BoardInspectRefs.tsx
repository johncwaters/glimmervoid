import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { WHITEBOARD_LIMITS } from '#shared/contracts/whiteboard.ts';
import { CLOSE_ICON_PATH, createLineIcon } from '../../svg-dom.ts';
import { Button } from '../../ui/Button.tsx';
import { actionSlugOf, NEW_REF, removeListItem, replaceListItem, validRefOf } from '../board-inspect-core.ts';
import { BoardInspectInput } from './BoardInspectInput.tsx';

interface BoardInspectRefsProps {
  owner: string;
  refs: readonly string[];
  latestRefs: () => readonly string[] | null;
  onCommitRefs: (refs: string[]) => void;
}

export function BoardInspectRefs(props: BoardInspectRefsProps): JSX.Element {
  const editRefAt = (index: number, rawText: string): boolean => {
    const nextRef = validRefOf(rawText);
    const current = props.latestRefs();
    if (!nextRef || !current || current[index] === undefined) return false;
    props.onCommitRefs(replaceListItem(current, index, nextRef));
    return true;
  };

  const removeRefAt = (index: number) => {
    const current = props.latestRefs();
    if (!current) return;
    props.onCommitRefs(removeListItem(current, index));
  };

  const appendRef = () => {
    const current = props.latestRefs();
    if (!current) return;
    props.onCommitRefs([...current, NEW_REF]);
  };

  return (
    <div class="wb-inspect-list">
      <span class="wb-inspect-label">Refs</span>
      <For each={props.refs} keyed={false}>
        {(ref, index) => (
          <div class="wb-inspect-row">
            <BoardInspectInput
              field={`ref-${index}`}
              value={ref()}
              maxLength={WHITEBOARD_LIMITS.ref}
              ariaLabel={`Ref ${index + 1}`}
              onCommit={(text) => editRefAt(index, text)}
            />
            <Button
              ref={(buttonElement) => { buttonElement.dataset.field = `ref-${index}-remove`; }}
              variant="icon"
              size="small"
              label={`Remove ref ${ref()}`}
              icon={createLineIcon(CLOSE_ICON_PATH, '1.5')}
              action="remove"
              onClick={() => removeRefAt(index)}
            />
          </div>
        )}
      </For>
      <Button
        ref={(buttonElement) => { buttonElement.dataset.field = 'ref-add'; }}
        variant="quiet"
        size="small"
        label="Add ref"
        ariaLabel={`Add a ref to ${props.owner}`}
        action={actionSlugOf('Add ref')}
        disabled={props.refs.length >= WHITEBOARD_LIMITS.refsPerElement}
        onClick={appendRef}
      />
    </div>
  );
}
