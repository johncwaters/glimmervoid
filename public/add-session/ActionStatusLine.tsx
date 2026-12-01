import { createEffect } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { paintActionStatus } from '../action-status.ts';

interface ActionStatusLineProps {
  tone: 'busy' | 'error' | null;
  text: string;
}

export function ActionStatusLine(props: ActionStatusLineProps): JSX.Element {
  let lineEl: HTMLParagraphElement | undefined;
  createEffect(
    () => [props.tone, props.text] as const,
    ([tone, text]) => {
      if (lineEl) paintActionStatus(lineEl, tone, text);
    },
  );
  return (
    <p
      ref={(element) => {
        lineEl = element;
        element.setAttribute('role', 'status');
      }}
      class="dialog-hint add-session-status"
      hidden={props.text === ''}
    />
  );
}
