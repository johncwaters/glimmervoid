import type { JSX } from '@solidjs/web';
import { HIDE_PANE_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';

interface BoardPaneActions {
  onHide: () => void;
}

interface BoardPaneControlsProps extends BoardPaneActions {
  isShown: boolean;
}

function BoardPaneControls(props: BoardPaneControlsProps): JSX.Element {
  return <Button variant="icon" size="small" label="Hide board" icon={createLineIcon(HIDE_PANE_ICON_PATH, '1.5')} action="hide-session-board" hidden={!props.isShown} onClick={() => props.onHide()} />;
}

export function mountBoardPaneControls(host: HTMLElement, readIsShown: () => boolean, actions: BoardPaneActions): void {
  mountIsland(host, () => <BoardPaneControls isShown={readIsShown()} onHide={actions.onHide} />);
}
