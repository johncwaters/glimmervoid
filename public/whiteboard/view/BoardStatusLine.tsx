import { createEffect } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { paintActionStatus } from '../../action-status.ts';
import type { ActionStatusTone } from '../../action-status.ts';

const TONE_CLASS: Record<ActionStatusTone, string> = {
  busy: 'text-text-muted',
  ok: 'text-state-done',
  error: 'text-state-failed',
};

interface BoardStatusLineProps {
  tone: ActionStatusTone | null;
  text: string;
}

export function BoardStatusLine(props: BoardStatusLineProps): JSX.Element {
  let lineElement: HTMLParagraphElement | undefined;

  createEffect(
    () => [props.tone, props.text] as const,
    ([tone, text]) => {
      if (lineElement) paintActionStatus(lineElement, tone, text);
    },
  );

  return (
    <p
      ref={(element) => {
        lineElement = element;
        element.setAttribute('role', 'status');
        paintActionStatus(element, props.tone, props.text);
      }}
      class={['action-status', 'wb-status', props.tone ? `text-meta ${TONE_CLASS[props.tone]}` : '']}
      hidden={props.text === ''}
    />
  );
}
