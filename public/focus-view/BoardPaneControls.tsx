import type { JSX } from '@solidjs/web';
import { PaneToggleButton } from '../ui/PaneToggleButton.tsx';
import { mountIsland } from '../ui/island.ts';

interface BoardPaneActions {
  onHide: () => void;
}

interface BoardPaneControlsProps extends BoardPaneActions {
  isShown: boolean;
}

function BoardPaneControls(props: BoardPaneControlsProps): JSX.Element {
  return <PaneToggleButton label="Hide board" action="hide-session-board" paneSide="right" hidden={!props.isShown} onClick={() => props.onHide()} />;
}

export function mountBoardPaneControls(host: HTMLElement, readIsShown: () => boolean, actions: BoardPaneActions): void {
  mountIsland(host, () => <BoardPaneControls isShown={readIsShown()} onHide={actions.onHide} />);
}
