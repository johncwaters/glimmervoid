import { createUniqueId } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { WHITEBOARD_LIMITS } from '#shared/contracts/whiteboard.ts';
import type { Frame } from '#shared/contracts/whiteboard.ts';
import type { FieldCommit } from '../board-inspect-core.ts';
import { BoardInspectInput } from './BoardInspectInput.tsx';
import { BoardInspectToggle } from './BoardInspectToggle.tsx';

interface BoardInspectFrameProps {
  frame: Frame;
  reviewSection: JSX.Element;
  set: FieldCommit;
}

export function BoardInspectFrame(props: BoardInspectFrameProps): JSX.Element {
  const titleInputId = `wb-inspect-frame-title-${createUniqueId()}`;
  return (
    <>
      <h3 class="wb-inspect-heading">Frame</h3>
      <label class="wb-inspect-field" for={titleInputId}>
        <span class="wb-inspect-label">Title</span>
        <BoardInspectInput
          id={titleInputId}
          field="title"
          value={props.frame.title}
          maxLength={WHITEBOARD_LIMITS.title}
          onCommit={(title) => {
            props.set({ title: title.trim() });
            return true;
          }}
        />
      </label>
      <BoardInspectToggle
        field="collapsed"
        label="Stacked as one card"
        checked={props.frame.collapsed}
        onCommit={(collapsed) => props.set({ collapsed })}
      />
      {props.reviewSection}
    </>
  );
}
