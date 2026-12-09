import type { JSX } from '@solidjs/web';
import { BOARDS_OFF_ICON_PATH, MINIMIZE_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';

interface BoardPaneActions {
  onMinimize: () => void;
  onTurnOff: () => void;
}

interface BoardPaneControlsProps extends BoardPaneActions {
  isShown: boolean;
}

function BoardPaneControls(props: BoardPaneControlsProps): JSX.Element {
  return (
    <>
      <Button variant="icon" size="small" label="Minimize board" icon={createLineIcon(MINIMIZE_ICON_PATH, '1.5')} action="minimize-session-board" hidden={!props.isShown} onClick={() => props.onMinimize()} />
      <Button variant="icon" size="small" label="Turn off boards for this session" icon={createLineIcon(BOARDS_OFF_ICON_PATH, '1.5')} action="turn-off-session-boards" hidden={!props.isShown} onClick={() => props.onTurnOff()} />
    </>
  );
}

export function mountBoardPaneControls(host: HTMLElement, readIsShown: () => boolean, actions: BoardPaneActions): void {
  mountIsland(host, () => <BoardPaneControls isShown={readIsShown()} onMinimize={actions.onMinimize} onTurnOff={actions.onTurnOff} />);
}
