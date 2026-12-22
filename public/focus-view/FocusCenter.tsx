import type { JSX } from '@solidjs/web';
import { mountIsland } from '../ui/island.ts';
import type { FocusCenterFacts } from './focus-center-core.ts';
import { focusCenterShape, NO_SESSION_DESCRIPTION, NO_SESSION_TITLE } from './focus-center-core.ts';
import { EmptyState } from '../ui/EmptyState.tsx';

interface FocusCenterProps {
  facts: FocusCenterFacts;
  panes: HTMLElement;
  emptyRef: (empty: HTMLElement) => void;
}

function FocusCenter(props: FocusCenterProps): JSX.Element {
  const shape = (): ReturnType<typeof focusCenterShape> => focusCenterShape(props.facts);
  return (
    <>
      <div class="focus-empty" hidden={!shape().isEmptyShown} ref={(empty) => props.emptyRef(empty)}>
        <div hidden={!shape().isCopyShown}><EmptyState variant="centered" title={NO_SESSION_TITLE} text={NO_SESSION_DESCRIPTION} /></div>
      </div>
      {props.panes}
    </>
  );
}

export function mountFocusCenter(host: HTMLElement, panes: HTMLElement, readFacts: () => FocusCenterFacts, emptyRef: (empty: HTMLElement) => void): void {
  mountIsland(host, () => <FocusCenter facts={readFacts()} panes={panes} emptyRef={emptyRef} />);
}
