import { Show, createEffect, createMemo, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { markAsNotCredential } from '../dom-helpers.ts';
import { switchSessionModel, switchableSetupOf } from '../session-card/card-model.ts';
import { Combobox } from '../ui/Combobox.tsx';
import { Listbox } from '../ui/Listbox.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import {
  CLOSED_MODEL_PICKER_STATE,
  applyModelPickerQuery,
  decideModelFindKeydown,
  decideModelPickerPanelKeydown,
  effortPickerOptionsOf,
  modelOptionClassOf,
  modelPickerDisplayOf,
  modelPickerSectionsOf,
  openModelPickerState,
  pickEffortChoice,
  pickListedModel,
  pickModelOption,
  pickTypedModel,
  pickedModelOptionOf,
  selectModelPickerStep,
} from './model-picker-core.ts';
import type { ModelPickerEffortOption, ModelPickerOption } from './model-picker-core.ts';

const FIND_MODEL_PLACEHOLDER = 'Find or type a model';
const PANEL_FOCUSABLE_SELECTOR = 'button:not([hidden]):not(:disabled), input:not([tabindex="-1"]), [tabindex="0"]';

function panelFocusablesOf(panel: HTMLElement): HTMLElement[] {
  return [...panel.querySelectorAll<HTMLElement>(PANEL_FOCUSABLE_SELECTOR)].filter((element) => element.getClientRects().length > 0);
}

export interface ModelPickerHandle {
  toggle(triggerElement: HTMLButtonElement): void;
  close(): void;
}

interface ModelPickerProps {
  sessionId: string;
  canOpen: () => boolean;
  onFailure: (failureText: string) => void;
  onOpenChange?: (isOpen: boolean) => void;
  onHandle?: (handle: ModelPickerHandle) => void;
}

export function ModelPicker(props: ModelPickerProps): JSX.Element {
  const pickerState = createSyncedSignal(CLOSED_MODEL_PICKER_STATE);
  let panelElement: HTMLDivElement | undefined;
  let findInputElement: HTMLInputElement | undefined;
  let listElement: HTMLElement | undefined;
  let triggerElement: HTMLButtonElement | undefined;

  const focusStepTarget = (target: 'find' | 'selected-effort'): void => {
    if (target === 'find') {
      findInputElement?.focus();
      return;
    }
    listElement?.querySelector<HTMLElement>('.add-session-row[aria-selected="true"]')?.focus();
  };

  const closePicker = (shouldReturnFocus: boolean): void => {
    if (!pickerState.peek().isOpen) return;
    pickerState.update(CLOSED_MODEL_PICKER_STATE);
    flush();
    props.onOpenChange?.(false);
    if (shouldReturnFocus && triggerElement?.isConnected) triggerElement.focus();
  };

  const applyActionOutcome = (actionOutcome: ReturnType<typeof pickListedModel>): void => {
    pickerState.update(actionOutcome.state);
    flush();
    if (actionOutcome.outcome === 'step-effort') {
      focusStepTarget('selected-effort');
      return;
    }
    props.onOpenChange?.(false);
    if (triggerElement?.isConnected) triggerElement.focus();
    if (actionOutcome.switchSetup === null) return;
    void switchSessionModel(props.sessionId, actionOutcome.switchSetup).then((refusalText) => {
      if (refusalText !== null) props.onFailure(refusalText);
    });
  };

  const switchStep = (step: 'models' | 'effort'): void => {
    const current = pickerState.peek();
    if (!current.isOpen) return;
    const transition = selectModelPickerStep(current, step);
    pickerState.update(transition.state);
    flush();
    focusStepTarget(transition.focusTarget);
  };

  const togglePicker = (nextTrigger: HTMLButtonElement): void => {
    if (pickerState.peek().isOpen) {
      closePicker(false);
      return;
    }
    const switchable = switchableSetupOf(props.sessionId);
    if (switchable === null || !props.canOpen()) return;
    triggerElement = nextTrigger;
    pickerState.update(openModelPickerState(switchable.catalog, switchable.setup));
    flush();
    props.onOpenChange?.(true);
    focusStepTarget('find');
  };

  createEffect(
    () => pickerState.read().isOpen,
    (isOpen) => {
      if (!isOpen) return;
      const handleOutsidePointer = (event: PointerEvent): void => {
        if (!(event.target instanceof Node)) return;
        if (panelElement?.contains(event.target) || triggerElement?.contains(event.target)) return;
        closePicker(false);
      };
      const handlePanelKeyDown = (event: KeyboardEvent): void => {
        const focusables = panelElement === undefined ? [] : panelFocusablesOf(panelElement);
        const decision = decideModelPickerPanelKeydown({
          key: event.key,
          isShiftHeld: event.shiftKey,
          focusIndex: document.activeElement instanceof HTMLElement ? focusables.indexOf(document.activeElement) : -1,
          focusableCount: focusables.length,
        });
        if (decision.kind === 'none') return;
        event.preventDefault();
        event.stopPropagation();
        if (decision.kind === 'focus') {
          focusables[decision.focusIndex]?.focus();
          return;
        }
        closePicker(true);
      };
      const activePanel = panelElement;
      document.addEventListener('pointerdown', handleOutsidePointer, true);
      activePanel?.addEventListener('keydown', handlePanelKeyDown);
      return () => {
        document.removeEventListener('pointerdown', handleOutsidePointer, true);
        activePanel?.removeEventListener('keydown', handlePanelKeyDown);
      };
    },
  );

  props.onHandle?.({
    toggle: togglePicker,
    close: () => closePicker(false),
  });

  const openState = createMemo(() => {
    const state = pickerState.read();
    return state.isOpen ? state : undefined;
  });

  return (
    <Show when={openState()}>
      {(activeState) => {
        const display = createMemo(() => modelPickerDisplayOf(activeState()));
        const sections = createMemo(() => modelPickerSectionsOf(activeState()));
        const effortPick = createMemo(() => effortPickerOptionsOf(activeState()));
        const pickedModelOption = createMemo(() => pickedModelOptionOf(activeState()));

        return (
          <div
            ref={(element) => {
              panelElement = element;
              element.setAttribute('role', 'group');
              element.setAttribute('aria-label', 'Change model');
            }}
            class="chat-model-pick add-session-popover"
          >
            <p class="add-session-sentence">
              Continue on{' '}
              <Pressable
                class="add-session-word"
                aria-expanded={display().isModelExpanded}
                onClick={() => switchStep('models')}
              >
                {display().modelLabel}
              </Pressable>
              {display().showsEffort ? ' at ' : ''}
              <Pressable
                class="add-session-word"
                aria-expanded={display().isEffortExpanded}
                hidden={!display().showsEffort}
                onClick={() => switchStep('effort')}
              >
                {display().effortLabel}
              </Pressable>
            </p>
            <Show when={display().slot === 'model'}>
              <Combobox<ModelPickerOption>
                class="add-session-pick"
                slot="model"
                topClass="add-session-top"
                title={<p class="add-session-slot-title">{display().slotTitle}</p>}
                controlClass="add-session-find-control"
                inputClass="dialog-input add-session-find"
                placeholder={FIND_MODEL_PLACEHOLDER}
                listClass="add-session-list"
                listLabel="Models"
                sectionClass="add-session-list-label"
                sections={sections()}
                optionKey={(option) => option.key}
                optionText={(option) => option.label}
                optionClass={modelOptionClassOf}
                renderOption={(option) => (
                  <>
                    <span class="add-session-row-name">{option.label}</span>
                    <Show when={option.kind === 'model' ? option.meta : null}>
                      {(meta) => <span class="add-session-row-meta">{meta()}</span>}
                    </Show>
                    <Show when={option.kind === 'typed'}>
                      <span class="add-session-row-chevron" />
                    </Show>
                  </>
                )}
                picked={pickedModelOption()}
                query={activeState().query}
                onQueryChange={(query) => {
                  const current = pickerState.peek();
                  if (current.isOpen) pickerState.update(applyModelPickerQuery(current, query));
                }}
                onPick={(option) => {
                  const current = pickerState.peek();
                  if (current.isOpen) applyActionOutcome(pickModelOption(current, option));
                }}
                onInputKeyDown={(event, hasHighlightedOption) => {
                  const current = pickerState.peek();
                  if (!current.isOpen) return;
                  const decision = decideModelFindKeydown(current, event.key, hasHighlightedOption);
                  if (decision.kind === 'none') return;
                  event.preventDefault();
                  if (decision.kind === 'pick-listed') {
                    applyActionOutcome(pickListedModel(current, decision.provider, decision.modelId));
                    return;
                  }
                  applyActionOutcome(pickTypedModel(current, decision.provider, decision.modelId));
                }}
                inputRef={(element) => { findInputElement = markAsNotCredential(element); }}
                listRef={(element) => { listElement = element; }}
              />
            </Show>
            <Show when={display().slot === 'effort'}>
              <div class="add-session-pick" data-slot="effort">
                <div class="add-session-top">
                  <p class="add-session-slot-title">{display().slotTitle}</p>
                  <input class="dialog-input add-session-find" type="text" tabindex={-1} aria-label={FIND_MODEL_PLACEHOLDER} placeholder={FIND_MODEL_PLACEHOLDER} readonly />
                </div>
                <div class="add-session-list">
                  <Pressable class="add-session-row add-session-row-back" data-key={effortPick().backRow.key} onClick={() => switchStep('models')}>
                    <span class="add-session-row-chevron" />
                    <span class="add-session-row-name">{effortPick().backRow.label}</span>
                  </Pressable>
                  <Listbox<ModelPickerEffortOption>
                    ref={(element) => { listElement = element; }}
                    class="add-session-list-options"
                    label="Effort"
                    options={effortPick().options}
                    optionKey={(option) => option.key}
                    optionText={(option) => option.label}
                    optionClass={() => 'add-session-row'}
                    renderOption={(option) => <span class="add-session-row-name">{option.label}</span>}
                    pickedKeys={effortPick().pickedKeys}
                    onPick={(option) => {
                      const current = pickerState.peek();
                      if (current.isOpen) applyActionOutcome(pickEffortChoice(current, option.effort));
                    }}
                  />
                </div>
              </div>
            </Show>
          </div>
        );
      }}
    </Show>
  );
}
