import { createEffect, createMemo, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import {
  CREDENTIAL_OPT_OUT_ATTRIBUTES,
  textAreaDescriptor,
  textInputDescriptor,
} from './text-input-core.ts';
import type { TextFieldCoreOptions, TextInputSize, TextInputType } from './text-input-core.ts';

type TextFieldEventProps = TextFieldCoreOptions & {
  onInput?: (value: string) => void;
  onChange?: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  onBlur?: () => void;
  class?: string;
};

type TextInputProps = TextFieldEventProps & {
  type?: TextInputType;
  size?: TextInputSize;
  description?: string;
  listId?: string;
  hidden?: boolean;
  onFocus?: () => void;
  step?: string;
  min?: string;
  max?: string;
  ref?: (element: HTMLInputElement) => void;
};

type TextAreaProps = TextFieldEventProps & {
  rows?: number;
  ref?: (element: HTMLTextAreaElement) => void;
};

function createFieldValue(props: TextFieldCoreOptions, field: () => HTMLInputElement | HTMLTextAreaElement | null) {
  const committedValue = createMemo(() => props.value);
  createEffect(
    () => ({ element: field(), value: committedValue() }),
    ({ element, value }) => {
      if (element && value !== undefined && element.value !== value) element.value = value;
    },
  );
  return committedValue;
}

export function TextInput(props: TextInputProps): JSX.Element {
  const [inputElement, setInputElement] = createSignal<HTMLInputElement | null>(null);
  const committedValue = createFieldValue(props, inputElement);
  const descriptor = createMemo(() => textInputDescriptor({
    id: props.id,
    placeholder: props.placeholder,
    label: props.label,
    labelledBy: props.labelledBy,
    spellcheck: props.spellcheck,
    disabled: props.disabled,
    type: props.type,
    size: props.size,
  }));

  createEffect(
    () => ({ element: inputElement(), spellcheck: descriptor().spellcheck }),
    ({ element, spellcheck }) => {
      if (!element) return;
      element.spellcheck = spellcheck;
    },
  );

  return (
    <input
      ref={(element) => {
        setInputElement(element);
        element.spellcheck = descriptor().spellcheck;
        const value = committedValue();
        if (value !== undefined) element.value = value;
        props.ref?.(element);
      }}
      class={props.class ? `${descriptor().className} ${props.class}` : descriptor().className}
      type={descriptor().type}
      data-size={descriptor().size}
      autocomplete={descriptor().autocomplete}
      data-bwignore={descriptor().isCredentialOptOut ? CREDENTIAL_OPT_OUT_ATTRIBUTES['data-bwignore'] : undefined}
      data-1p-ignore={descriptor().isCredentialOptOut ? CREDENTIAL_OPT_OUT_ATTRIBUTES['data-1p-ignore'] : undefined}
      data-lpignore={descriptor().isCredentialOptOut ? CREDENTIAL_OPT_OUT_ATTRIBUTES['data-lpignore'] : undefined}
      data-form-type={descriptor().isCredentialOptOut ? CREDENTIAL_OPT_OUT_ATTRIBUTES['data-form-type'] : undefined}
      id={descriptor().id}
      placeholder={descriptor().placeholder}
      aria-label={descriptor().ariaLabel}
      aria-labelledby={descriptor().ariaLabelledBy}
      aria-description={props.description}
      list={props.listId}
      hidden={props.hidden}
      step={props.step}
      min={props.min}
      max={props.max}
      disabled={descriptor().disabled}
      onInput={(event) => props.onInput?.(event.currentTarget.value)}
      onChange={(event) => props.onChange?.(event.currentTarget.value)}
      onKeyDown={(event) => props.onKeyDown?.(event)}
      onFocus={() => props.onFocus?.()}
      onBlur={() => props.onBlur?.()}
    />
  );
}

export function TextArea(props: TextAreaProps): JSX.Element {
  const [areaElement, setAreaElement] = createSignal<HTMLTextAreaElement | null>(null);
  const committedValue = createFieldValue(props, areaElement);
  const descriptor = createMemo(() => textAreaDescriptor({
    id: props.id,
    placeholder: props.placeholder,
    label: props.label,
    labelledBy: props.labelledBy,
    spellcheck: props.spellcheck,
    disabled: props.disabled,
    rows: props.rows,
  }));

  createEffect(
    () => ({ element: areaElement(), spellcheck: descriptor().spellcheck }),
    ({ element, spellcheck }) => {
      if (!element) return;
      if (spellcheck === undefined) {
        element.removeAttribute('spellcheck');
        return;
      }
      element.spellcheck = spellcheck;
    },
  );

  return (
    <textarea
      ref={(element) => {
        setAreaElement(element);
        const spellcheck = descriptor().spellcheck;
        if (spellcheck !== undefined) element.spellcheck = spellcheck;
        const value = committedValue();
        if (value !== undefined) element.value = value;
        props.ref?.(element);
      }}
      class={props.class ? `${descriptor().className} ${props.class}` : descriptor().className}
      data-size={descriptor().size}
      rows={descriptor().rows}
      autocomplete={descriptor().autocomplete}
      id={descriptor().id}
      placeholder={descriptor().placeholder}
      aria-label={descriptor().ariaLabel}
      aria-labelledby={descriptor().ariaLabelledBy}
      disabled={descriptor().disabled}
      onInput={(event) => props.onInput?.(event.currentTarget.value)}
      onChange={(event) => props.onChange?.(event.currentTarget.value)}
      onKeyDown={(event) => props.onKeyDown?.(event)}
      onBlur={() => props.onBlur?.()}
    />
  );
}
