import { Button as KobalteButton } from '@kobalte/core/button';
import { omit } from 'solid-js';
import type { JSX } from '@solidjs/web';

type PressableSpanProps = Omit<JSX.HTMLAttributes<HTMLSpanElement>, 'role' | 'tabindex' | 'onKeyDown' | 'onClick' | 'ref'> & {
  ref?: (element: HTMLSpanElement) => void;
  onClick: (event: MouseEvent) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
};

const PRESS_KEYS = new Set(['Enter', ' ']);

export function PressableSpan(props: PressableSpanProps): JSX.Element {
  const rest = omit(props, 'onKeyDown');
  const pressOnKey = (event: KeyboardEvent): void => {
    props.onKeyDown?.(event);
    const span = event.currentTarget;
    if (event.defaultPrevented || event.target !== span || !PRESS_KEYS.has(event.key)) return;
    event.preventDefault();
    if (!event.repeat && span instanceof HTMLElement) span.click();
  };

  return <KobalteButton {...rest} as="span" role="button" tabindex={0} onKeyDown={pressOnKey} />;
}
