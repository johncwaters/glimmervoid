import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';

interface BoardLinkPopupProps {
  boardTitle: string;
  copyControl: HTMLElement;
  showBoardChange: () => void;
}

function BoardLinkPopup(props: BoardLinkPopupProps) {
  return (
    <>
      <div class="terminal-link-popup-url terminal-link-popup-host">{props.boardTitle}</div>
      <div class="terminal-link-popup-footer">
        <Button variant="primary" size="small" label="Show me" action="show-board-change" onClick={() => props.showBoardChange()} />
        {props.copyControl}
      </div>
    </>
  );
}

export function mountBoardLinkPopup(props: BoardLinkPopupProps): HTMLElement {
  const host = (<div class="terminal-link-popup-board" />) as HTMLDivElement;
  mountIsland(host, () => <BoardLinkPopup {...props} />);
  return host;
}
