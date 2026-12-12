import { createMemo, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { Button, OutlineIconButton } from '../ui/Button.tsx';
import { createPrStatusIcon } from '../github/pr-status-icon.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { PLUS_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { groupHeaderAttributes } from './focus-rail-core.ts';
import type { RosterGroupHeaderModel } from './focus-rail-core.ts';

const FOLD_CHEVRON_PATH = 'M4 6l4 4l4-4';

interface RosterGroupHeaderProps {
  group: RosterGroupHeaderModel;
  onAdd: (path: string | undefined, label: string | undefined) => void;
  onToggleBoard?: (group: RosterGroupHeaderModel) => void;
  canFold?: boolean;
}

export function RosterGroupHeader(props: RosterGroupHeaderProps): JSX.Element {
  const attributes = createMemo(() => groupHeaderAttributes(props.group));
  return (
    <div
      class="session-group-header"
      data-key={attributes().key}
      data-path={attributes().path}
      data-label={attributes().label}
      data-folded={attributes().folded}
      data-waiting={attributes().waiting}
    >
      <Pressable
        class="ui-button session-group-fold"
        data-variant="icon"
        data-size="small"
        data-action="fold-group"
        aria-label="Project sessions"
        aria-expanded={attributes().expanded}
        hidden={!props.canFold}
      >
        {createLineIcon(FOLD_CHEVRON_PATH)}
      </Pressable>
      <span class="session-group-label">{attributes().label}</span>
      <span class="session-group-count" hidden={attributes().isCountHidden}>{attributes().count}</span>
      <span class="session-group-rule" aria-hidden="true" />
      <Show when={props.onToggleBoard}>
        {(onToggleBoard) => (
          <OutlineIconButton
            states={['idle', 'pressed']}
            state={props.group.isBoardOpen ? 'pressed' : 'idle'}
            size="small"
            label="Project board"
            icon={createPrStatusIcon('board')}
            action="toggle-group-board"
            hidden={attributes().isBoardToggleHidden}
            onClick={() => onToggleBoard()(props.group)}
          />
        )}
      </Show>
      <Button variant="icon" size="small" label="Add session to this project" icon={createLineIcon(PLUS_ICON_PATH)} action="add-group-session" hidden={attributes().isAddHidden} onClick={() => props.onAdd(attributes().path, attributes().label)} />
    </div>
  );
}
