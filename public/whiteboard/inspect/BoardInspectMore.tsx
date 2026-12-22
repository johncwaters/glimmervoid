import type { JSX } from '@solidjs/web';
import { Disclosure } from '../../ui/Disclosure.tsx';
import { isBoardInspectMoreOpen, setBoardInspectMoreOpen } from '../../ui-prefs.ts';

interface BoardInspectMoreProps {
  children: JSX.Element;
}

export function BoardInspectMore(props: BoardInspectMoreProps): JSX.Element {
  return (
    <Disclosure
      summary="More"
      bodyClass="wb-inspect-disclosure-body"
      dataAttributes={{ 'data-disclosure': 'more' }}
      open={isBoardInspectMoreOpen()}
      onToggle={(isOpen) => {
        if (isOpen !== isBoardInspectMoreOpen()) setBoardInspectMoreOpen(isOpen);
      }}
    >
      {props.children}
    </Disclosure>
  );
}
