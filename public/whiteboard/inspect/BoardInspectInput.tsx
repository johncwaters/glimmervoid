import { createEffect, createMemo, useContext } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { CREDENTIAL_OPT_OUT_ATTRIBUTES } from '../../ui/text-input-core.ts';
import { InspectorResyncContext } from './inspector-resync.ts';

interface BoardInspectInputProps {
  id?: string;
  field: string;
  value: string;
  maxLength: number;
  placeholder?: string;
  ariaLabel?: string;
  onCommit?: (value: string) => boolean;
  inputRef?: (element: HTMLInputElement) => void;
}

export function BoardInspectInput(props: BoardInspectInputProps): JSX.Element {
  let inputElement: HTMLInputElement | undefined;
  let lastSyncedValue = '';
  let lastResyncSeq = 0;
  const committedValue = createMemo(() => props.value);
  const resyncSeq = useContext(InspectorResyncContext);

  createEffect(
    () => [committedValue(), resyncSeq()] as const,
    ([nextValue, nextResyncSeq]) => {
      if (!inputElement) return;
      const isForcedResync = nextResyncSeq !== lastResyncSeq;
      lastResyncSeq = nextResyncSeq;
      if (isForcedResync && props.onCommit) {
        if (document.activeElement !== inputElement) {
          inputElement.value = nextValue;
          lastSyncedValue = nextValue;
          return;
        }
        lastSyncedValue = inputElement.value;
        return;
      }
      if (document.activeElement === inputElement) {
        if (inputElement.value === nextValue) lastSyncedValue = nextValue;
        return;
      }
      if (inputElement.value !== nextValue) inputElement.value = nextValue;
      lastSyncedValue = nextValue;
    },
  );

  return (
    <input
      ref={(element) => {
        inputElement = element;
        props.inputRef?.(element);
      }}
      id={props.id}
      class="wb-inspect-input"
      type="text"
      autocomplete="off"
      data-bwignore={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-bwignore']}
      data-1p-ignore={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-1p-ignore']}
      data-lpignore={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-lpignore']}
      data-form-type={CREDENTIAL_OPT_OUT_ATTRIBUTES['data-form-type']}
      maxlength={props.maxLength}
      placeholder={props.placeholder}
      data-field={props.field}
      aria-label={props.ariaLabel}
      onChange={(event) => {
        if (!props.onCommit) return;
        const accepted = props.onCommit(event.currentTarget.value);
        if (accepted !== false) return;
        event.currentTarget.value = committedValue();
        lastSyncedValue = committedValue();
      }}
      onBlur={(event) => {
        if (event.currentTarget.value !== lastSyncedValue) return;
        if (event.currentTarget.value === committedValue()) return;
        event.currentTarget.value = committedValue();
        lastSyncedValue = committedValue();
      }}
    />
  );
}
