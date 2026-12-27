import type { JSX } from '@solidjs/web';
import { Match, Show, Switch, createContext, createEffect, onCleanup, useContext } from 'solid-js';
import { displayHasPickablePage } from '#shared/contracts/session-displays.ts';
import { displayViewCountsOf } from '../state/collections/session-displays.ts';
import { BACK_ICON_PATH, CLOSE_ICON_PATH, FORWARD_ICON_PATH, PICK_ELEMENT_ICON_PATH, SKETCH_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button, OutlineIconButton } from '../ui/Button.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Tag } from '../ui/Tag.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import type { DisplayPagePickerBridge } from './display-page-frame.ts';
import type { DisplaySketchBridge } from './display-sketch-bridge.ts';
import type { PickedDisplayElement, PickerState } from './display-pane-core.ts';
import { displayOfItem, pickerBarKeyAction } from './display-pane-core.ts';
import { showDisplayView, shownDisplayItemOf } from './shown-display.ts';

const DisplayPickerContext = createContext<DisplayPagePickerBridge | null>(null);

export function useDisplayPicker(): DisplayPagePickerBridge | null {
  return useContext(DisplayPickerContext);
}

interface DisplayPaneTrailProps {
  sessionId: string | null;
  picker: DisplayPagePickerBridge;
  sketch: DisplaySketchBridge;
  onClose: () => void;
}

function DisplayViewSteps(props: { sessionId: string }): JSX.Element {
  const counts = () => displayViewCountsOf(props.sessionId);
  const hasOtherViews = () => shownDisplayItemOf(props.sessionId)?.kind === 'display' && counts().olderCount + counts().newerCount > 0;
  return (
    <Show when={hasOtherViews()}>
      <Button variant="icon" size="small" label="Older view" icon={createLineIcon(BACK_ICON_PATH, '1.5')} action="show-older-display" disabled={counts().olderCount === 0} onClick={() => showDisplayView(props.sessionId, 'older')} />
      <Button variant="icon" size="small" label="Newer view" icon={createLineIcon(FORWARD_ICON_PATH, '1.5')} action="show-newer-display" disabled={counts().newerCount === 0} onClick={() => showDisplayView(props.sessionId, 'newer')} />
    </Show>
  );
}

export function DisplayPaneTrail(props: DisplayPaneTrailProps): JSX.Element {
  const hasDisplay = () => props.sessionId !== null && shownDisplayItemOf(props.sessionId)?.kind === 'display';
  const hasPages = () => {
    if (props.sessionId === null) return false;
    const item = shownDisplayItemOf(props.sessionId);
    return displayHasPickablePage(item === null ? null : (displayOfItem(item) ?? null));
  };
  return (
    <>
      <Show when={hasDisplay()}>
        <OutlineIconButton
          size="small"
          label="Sketch"
          icon={createLineIcon(SKETCH_ICON_PATH, '1.5')}
          action="toggle-display-sketch"
          states={['idle', 'pressed']}
          state={props.sketch.state().phase === 'closed' ? 'idle' : 'pressed'}
          onClick={() => props.sketch.toggle()}
        />
      </Show>
      <Show when={hasPages()}>
        <OutlineIconButton
          size="small"
          label="Pick element"
          icon={createLineIcon(PICK_ELEMENT_ICON_PATH, '1.5')}
          action="pick-display-element"
          states={['idle', 'pressed']}
          state={props.picker.state().phase === 'picking' ? 'pressed' : 'idle'}
          onClick={() => props.picker.toggle()}
        />
      </Show>
      <Show when={props.sessionId}>{(sessionId) => <DisplayViewSteps sessionId={sessionId()} />}</Show>
      <Show when={props.sessionId !== null && shownDisplayItemOf(props.sessionId) !== null}>
        <Button
          variant="icon"
          size="small"
          label="Close display"
          icon={createLineIcon(CLOSE_ICON_PATH, '1.5')}
          action="close-session-display"
          onClick={() => props.onClose()}
        />
      </Show>
    </>
  );
}

interface PickedElementControlsProps {
  element: PickedDisplayElement;
  state: PickerState;
  onNoteInput: (value: string) => void;
  onSend: () => void;
  onPaste: () => void;
  onCancel: () => void;
}

function PickedElementControls(props: PickedElementControlsProps): JSX.Element {
  const isDelivering = () => props.state.phase === 'delivering';
  const onKeyDown = (event: KeyboardEvent): void => {
    const keyAction = pickerBarKeyAction(event.key, event.shiftKey);
    if (keyAction === null) return;
    event.preventDefault();
    if (keyAction === 'cancel') {
      props.onCancel();
      return;
    }
    props.onSend();
  };
  return (
    <>
      <div class="display-picker-head">
        <Tag text={props.element.tag} tone="accent" />
        <code class="display-picker-selector">{props.element.selector}</code>
        <Button variant="icon" size="small" label="Cancel" icon={createLineIcon(CLOSE_ICON_PATH, '1.5')} action="cancel-pick-display-element" disabled={isDelivering()} onClick={() => props.onCancel()} />
      </div>
      <p class="display-picker-snippet" hidden={!props.element.textSnippet}>{props.element.textSnippet ?? ''}</p>
      <div class="display-picker-controls">
        <TextInput size="small" class="display-picker-note" label="Note for the agent" placeholder="Optional instruction for the agent" value={props.state.note} disabled={isDelivering()} onInput={(value) => props.onNoteInput(value)} onKeyDown={onKeyDown} />
        <div class="display-picker-actions">
          <Button variant="secondary" size="small" label="Paste" action="paste-picked-element" disabled={isDelivering()} onClick={() => props.onPaste()} />
          <Button variant="primary" size="small" label="Send" action="send-picked-element" disabled={isDelivering()} onClick={() => props.onSend()} />
        </div>
      </div>
      <p class="display-picker-status" hidden={!isDelivering()}>Delivering to session</p>
      <ErrorLine text={props.state.error} />
    </>
  );
}

interface DisplayPickerShellProps {
  resetKey: string;
  picker: DisplayPagePickerBridge;
  children: JSX.Element;
}

export function DisplayPickerShell(props: DisplayPickerShellProps): JSX.Element {
  createEffect(() => props.resetKey, () => props.picker.reset(), { defer: true });
  onCleanup(() => props.picker.reset());
  return (
    <DisplayPickerContext value={props.picker}>
      <div class="display-pane-content">
        <Show when={props.picker.state().phase !== 'idle'}>
          <section class="display-picker-bar" aria-label="Picked element" data-phase={props.picker.state().phase}>
            <Switch>
              <Match when={props.picker.state().phase === 'picking'}>
                <div class="display-picker-head">
                  <p class="display-picker-hint">Click an element on the page to pick its selector. Press Escape to cancel.</p>
                  <Button variant="quiet" size="small" label="Cancel" action="cancel-pick-display-element" onClick={() => props.picker.cancel()} />
                </div>
                <ErrorLine text={props.picker.state().error} />
              </Match>
              <Match when={props.picker.state().picked}>
                {(element) => (
                  <PickedElementControls
                    element={element()}
                    state={props.picker.state()}
                    onNoteInput={(note) => props.picker.setNote(note)}
                    onSend={() => props.picker.deliver(true)}
                    onPaste={() => props.picker.deliver(false)}
                    onCancel={() => props.picker.cancel()}
                  />
                )}
              </Match>
            </Switch>
          </section>
        </Show>
        {props.children}
      </div>
    </DisplayPickerContext>
  );
}
