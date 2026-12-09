import type { JSX } from '@solidjs/web';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';

interface BoardPaneControlsProps {
  isShown: boolean;
  onMinimize: () => void;
}

function BoardPaneControls(props: BoardPaneControlsProps): JSX.Element {
  return <Button variant="quiet" size="small" label="Minimize" action="minimize-session-board" hidden={!props.isShown} onClick={() => props.onMinimize()} />;
}

export function mountBoardPaneControls(host: HTMLElement, readIsShown: () => boolean, onMinimize: () => void): void {
  mountIsland(host, () => <BoardPaneControls isShown={readIsShown()} onMinimize={onMinimize} />);
}
