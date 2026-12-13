import type { JSX } from '@solidjs/web';
import { openAddSessionDialog } from '../session-actions.ts';
import { PLUS_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Pressable } from '../ui/Pressable.tsx';

export function AddSessionRow(): JSX.Element {
  return (
    <Pressable class="roster-add-row" data-action="add-session" onClick={() => openAddSessionDialog()}>
      {createLineIcon(PLUS_ICON_PATH)}
      Session
    </Pressable>
  );
}
