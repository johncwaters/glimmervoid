import type { JSX } from '@solidjs/web';
import { MINIMIZE_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';

interface BoardPaneActions {
  onMinimize: () => void;
}

interface BoardPaneControlsProps extends BoardPaneActions {
  isShown: boolean;
}

function BoardPaneControls(props: BoardPaneControlsProps): JSX.Element {
  return <Button variant="icon" size="small" label="Minimize board" icon={createLineIcon(MINIMIZE_ICON_PATH, '1.5')} action="minimize-session-board" hidden={!props.isShown} onClick={() => props.onMinimize()} />;
}

export function mountBoardPaneControls(host: HTMLElement, readIsShown: () => boolean, actions: BoardPaneActions): void {
  mountIsland(host, () => <BoardPaneControls isShown={readIsShown()} onMinimize={actions.onMinimize} />);
}
