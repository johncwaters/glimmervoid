import { createUniqueId } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { WHITEBOARD_LIMITS } from '#shared/contracts/whiteboard.ts';
import type { Wire } from '#shared/contracts/whiteboard.ts';
import { SIDE_CHOICES, sideOf } from '../board-inspect-core.ts';
import type { FieldCommit } from '../board-inspect-core.ts';
import { BoardInspectInput } from './BoardInspectInput.tsx';
import { BoardInspectMore } from './BoardInspectMore.tsx';
import { BoardInspectSelect } from './BoardInspectSelect.tsx';
import { BoardInspectToggle } from './BoardInspectToggle.tsx';

interface BoardInspectWireProps {
  wire: Wire;
  reviewSection: JSX.Element;
  set: FieldCommit;
}

export function BoardInspectWire(props: BoardInspectWireProps): JSX.Element {
  const labelInputId = `wb-inspect-wire-label-${createUniqueId()}`;
  return (
    <>
      <h3 class="wb-inspect-heading">Wire</h3>
      <label class="wb-inspect-field" for={labelInputId}>
        <span class="wb-inspect-label">Label</span>
        <BoardInspectInput
          id={labelInputId}
          field="label"
          value={props.wire.label ?? ''}
          maxLength={WHITEBOARD_LIMITS.wireLabel}
          onCommit={(label) => {
            props.set({ label: label.trim() || null });
            return true;
          }}
        />
      </label>
      <BoardInspectMore>
        <BoardInspectToggle
          field="dashed"
          label="Dashed"
          checked={props.wire.dashed}
          onCommit={(dashed) => props.set({ dashed })}
        />
        <BoardInspectToggle
          field="flow"
          label="Flowing"
          checked={props.wire.flow}
          onCommit={(flow) => props.set({ flow })}
        />
        <BoardInspectSelect
          label="From side"
          field="fromSide"
          choices={SIDE_CHOICES}
          value={props.wire.fromSide ?? 'auto'}
          onCommit={(side) => props.set({ fromSide: sideOf(side) })}
        />
        <BoardInspectSelect
          label="To side"
          field="toSide"
          choices={SIDE_CHOICES}
          value={props.wire.toSide ?? 'auto'}
          onCommit={(side) => props.set({ toSide: sideOf(side) })}
        />
        {props.reviewSection}
      </BoardInspectMore>
    </>
  );
}
