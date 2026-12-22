import type { JSX } from '@solidjs/web';

type MessageTone = 'warning' | 'error';

interface MessageProps {
  tone: MessageTone;
  text: JSX.Element;
  id?: string;
}

const ROLE_BY_TONE = { warning: 'status', error: 'alert' } as const;

export function Message(props: MessageProps): JSX.Element {
  return <p class="ui-message" data-tone={props.tone} role={ROLE_BY_TONE[props.tone]} id={props.id}>{props.text}</p>;
}
