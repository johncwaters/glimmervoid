import type { JSX } from '@solidjs/web';
import { isBoardInspectMoreOpen, setBoardInspectMoreOpen } from '../../ui-prefs.ts';

interface BoardInspectMoreProps {
  children: JSX.Element;
}

export function BoardInspectMore(props: BoardInspectMoreProps): JSX.Element {
  return (
    <details
      class="wb-inspect-disclosure"
      data-disclosure="more"
      open={isBoardInspectMoreOpen()}
      onToggle={(event) => {
        const isOpen = event.currentTarget.open;
        if (isOpen !== isBoardInspectMoreOpen()) setBoardInspectMoreOpen(isOpen);
      }}
    >
      <summary class="wb-inspect-summary" data-field="more-summary">
        More
      </summary>
      <div class="wb-inspect-disclosure-body">{props.children}</div>
    </details>
  );
}
