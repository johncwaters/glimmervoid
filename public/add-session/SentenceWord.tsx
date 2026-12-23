import type { JSX } from '@solidjs/web';
import { Pressable } from '../ui/Pressable.tsx';

interface SentenceWordProps {
  slot: string;
  class?: string;
  isPlaceholder: 'true' | 'false';
  isDisabled: boolean;
  isExpanded: 'true' | 'false';
  onPress: () => void;
  wordRef: (element: HTMLButtonElement) => void;
  children: JSX.Element;
}

export function SentenceWord(props: SentenceWordProps): JSX.Element {
  return (
    <Pressable
      ref={(element) => props.wordRef(element)}
      class={props.class ?? 'add-session-word'}
      data-slot={props.slot}
      data-placeholder={props.isPlaceholder}
      disabled={props.isDisabled}
      aria-expanded={props.isExpanded}
      onClick={() => props.onPress()}
    >
      {props.children}
    </Pressable>
  );
}
