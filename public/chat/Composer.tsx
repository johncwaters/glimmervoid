import { Show, createMemo, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { CHAT_SEND_MAX_CHARS } from '#shared/contracts/control/session-messages.ts';
import { createLineIcon } from '../svg-dom.ts';
import { Button, OutlineIconButton } from '../ui/Button.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import {
  SEND_ICON_PATH,
  STOP_ICON_PATH,
  carriesFileTransferTypes,
  composerSlotStateOf,
  computeFittedInputHeightPx,
  decideComposerKeydown,
} from './composer-core.ts';
import { ModelPicker } from './ModelPicker.tsx';
import type { ModelPickerHandle } from './ModelPicker.tsx';
import { StatusRail } from './StatusRail.tsx';
import type { RailField } from './status-rail-core.ts';

const DEFAULT_PLACEHOLDER = 'Message the agent';

interface ComposerModelPickerConfig {
  sessionId: string;
  canOpen: () => boolean;
  onFailure: (failureText: string) => void;
}

export interface ComposerHandle {
  element: HTMLFormElement;
  input: HTMLTextAreaElement;
  focus(): void;
  readDraft(): string;
  restoreDraft(text: string): void;
  closeModelPicker(): void;
}

interface ComposerProps {
  class?: string;
  boardIsland?: boolean;
  inputClass?: string;
  placeholder?: string;
  ariaLabel?: string;
  ariaAutocomplete?: 'list' | 'none' | 'inline' | 'both';
  ariaActiveDescendant?: string | null;
  maxLength?: number;
  isTurnRunning?: boolean;
  railFields?: readonly RailField[];
  beforeInput?: JSX.Element;
  modelPicker?: ComposerModelPickerConfig;
  onDraft?: (text: string, isImmediate: boolean) => void;
  onSend?: (text: string) => void;
  onStop?: () => void;
  onInput?: (value: string, selectionStart: number) => void;
  onBlur?: () => void;
  onInputKeyDownCapture?: (event: KeyboardEvent, currentValue: string) => boolean;
  onHandle?: (handle: ComposerHandle) => void;
}

function fitInputHeight(input: HTMLTextAreaElement | undefined): void {
  if (!input) return;
  input.style.height = '';
  const targetHeightPx = computeFittedInputHeightPx(input.value, input.isConnected, input.scrollHeight);
  if (targetHeightPx === null) return;
  input.style.height = 'auto';
  input.style.height = `${computeFittedInputHeightPx(input.value, input.isConnected, input.scrollHeight) ?? targetHeightPx}px`;
}

export function Composer(props: ComposerProps): JSX.Element {
  const hasDraftText = createSyncedSignal(false);
  const [isModelPickerOpen, setIsModelPickerOpen] = createSignal(false);

  let formElement: HTMLFormElement | undefined;
  let inputElement: HTMLTextAreaElement | undefined;
  let modelPickerHandle: ModelPickerHandle | null = null;

  const isTurnRunning = createMemo(() => props.isTurnRunning ?? false);
  const railFields = createMemo(() => props.railFields ?? []);
  const slotState = createMemo(() => composerSlotStateOf(hasDraftText.read(), isTurnRunning()));

  const dispatchDraft = (isImmediate: boolean): void => {
    props.onDraft?.(inputElement?.value ?? '', isImmediate);
  };

  const submitDraft = (): void => {
    const text = (inputElement?.value ?? '').trim();
    if (text.length === 0) return;
    if (inputElement) inputElement.value = '';
    hasDraftText.update(false);
    fitInputHeight(inputElement);
    dispatchDraft(true);
    props.onSend?.(text);
  };

  const restoreDraft = (text: string): void => {
    if (inputElement) inputElement.value = text;
    hasDraftText.update(text.trim().length > 0);
    fitInputHeight(inputElement);
    dispatchDraft(true);
  };

  const notifyHandleWhenReady = (): void => {
    if (!formElement || !inputElement) return;
    const readyForm = formElement;
    const readyInput = inputElement;
    props.onHandle?.({
      element: readyForm,
      input: readyInput,
      focus: () => readyInput.focus(),
      readDraft: () => readyInput.value,
      restoreDraft,
      closeModelPicker: () => modelPickerHandle?.close(),
    });
  };

  const handleInputKeyDown = (event: KeyboardEvent): void => {
    if (props.onInputKeyDownCapture?.(event, inputElement?.value ?? '') === true) return;
    if (decideComposerKeydown(event) !== 'submit') return;
    event.preventDefault();
    submitDraft();
  };

  const formClassName = createMemo(() => (props.class ? `chat-composer ${props.class}` : 'chat-composer'));
  const inputClassName = createMemo(() => (props.inputClass ? `chat-composer-input ${props.inputClass}` : 'chat-composer-input'));

  return (
    <form
      ref={(element) => {
        formElement = element;
        notifyHandleWhenReady();
      }}
      class={formClassName()}
      data-board-island={props.boardIsland ? '' : undefined}
      onDragOver={(event) => {
        if (!event.dataTransfer || !carriesFileTransferTypes(Array.from(event.dataTransfer.types))) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'none';
      }}
      onDrop={(event) => {
        if (!event.dataTransfer || !carriesFileTransferTypes(Array.from(event.dataTransfer.types))) return;
        event.preventDefault();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        submitDraft();
      }}
    >
      <div class="chat-composer-row">
        {props.beforeInput}
        <textarea
          ref={(element) => {
            inputElement = element;
            notifyHandleWhenReady();
          }}
          class={inputClassName()}
          data-dashboard-shortcuts="allowed"
          rows={1}
          maxlength={props.maxLength ?? CHAT_SEND_MAX_CHARS}
          placeholder={props.placeholder ?? DEFAULT_PLACEHOLDER}
          aria-label={props.ariaLabel ?? DEFAULT_PLACEHOLDER}
          aria-autocomplete={props.ariaAutocomplete}
          aria-activedescendant={props.ariaActiveDescendant ?? undefined}
          onInput={(event) => {
            const target = event.currentTarget;
            hasDraftText.update(target.value.trim().length > 0);
            fitInputHeight(target);
            dispatchDraft(false);
            props.onInput?.(target.value, target.selectionStart);
          }}
          onFocus={() => fitInputHeight(inputElement)}
          onBlur={() => props.onBlur?.()}
          onKeyDown={handleInputKeyDown}
        />
        <div
          class="chat-composer-slot"
          data-has-draft={slotState().dataHasDraft}
          data-turn-running={slotState().dataTurnRunning}
        >
          <Button
            type="submit"
            variant="primary-icon"
            size="large"
            label="Send"
            class="chat-composer-send"
            icon={createLineIcon(SEND_ICON_PATH, '1.8')}
            disabled={slotState().isSendDisabled}
          />
          <OutlineIconButton
            label="Stop"
            class="chat-composer-stop"
            icon={createLineIcon(STOP_ICON_PATH, '1.8')}
            size="large"
            disabled={slotState().isStopDisabled}
            states={['idle']}
            onClick={() => props.onStop?.()}
          />
        </div>
      </div>
      <StatusRail
        fields={railFields()}
        isModelPickerOpen={isModelPickerOpen()}
        onChangeModel={(triggerElement) => modelPickerHandle?.toggle(triggerElement)}
      />
      <Show when={props.modelPicker}>
        {(pickerConfig) => (
          <ModelPicker
            sessionId={pickerConfig().sessionId}
            canOpen={pickerConfig().canOpen}
            onFailure={pickerConfig().onFailure}
            onOpenChange={setIsModelPickerOpen}
            onHandle={(handle) => { modelPickerHandle = handle; }}
          />
        )}
      </Show>
    </form>
  );
}
