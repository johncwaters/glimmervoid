import type { JSX } from '@solidjs/web';
import { For, Match, Switch, createEffect, createMemo } from 'solid-js';
import type { SessionDoc } from '#shared/contracts/session.ts';
import type { DocCloseCause } from '../doc-editor/doc-editor.ts';
import { displayClosedAtOf, displayOf } from '../state/collections/session-displays.ts';
import { sessionDocsOf } from '../state/collections/session-docs.ts';
import { SessionSecretRequest } from '../session-card/SecretRequest.tsx';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import type { DisplayDocClosedBy, DisplayDocHost } from './display-doc-editor.ts';
import { createDisplayDocEditor } from './display-doc-editor.ts';
import { displayQuestionOf, noteDisplayQuestionChange } from './shown-display.ts';
import { TerminalQuestion } from './DisplayChoices.tsx';
import { DisplayView } from './DisplayElements.tsx';
import { DisplayPaneTrail, DisplayPickerShell } from './DisplayElementPickerBar.tsx';
import { DisplayReplyShell } from './DisplayReplyBar.tsx';
import { DisplaySketchPad } from './DisplaySketchPad.tsx';
import { createDisplaySketchBridge } from './display-sketch-bridge.ts';
import type { DisplaySketchBridge } from './display-sketch-bridge.ts';
import { createDisplayPickerBridge } from './display-page-frame.ts';
import type { DisplayPagePickerBridge } from './display-page-frame.ts';
import { displayOfItem, docOfItem, paneItemOf } from './display-pane-core.ts';

interface DisplayPaneSlots {
  titleSlot: HTMLElement;
  trailSlot: HTMLElement;
  body: HTMLElement;
}

interface DisplayPaneActions {
  onClose: () => void;
}

function DocCard(props: { doc: SessionDoc; onEdit: () => void }): JSX.Element {
  return (
    <section class="display-card display-doc" aria-label={props.doc.name}>
      <h3 class="display-card-title">{props.doc.name}</h3>
      <span class="display-doc-path">{props.doc.path}</span>
      <Button variant="secondary" size="small" label="Edit" action="edit-session-doc" onClick={() => props.onEdit()} />
    </section>
  );
}

function DisplayPaneContent(props: { sessionId: string | null; onEditDoc: () => void; picker: DisplayPagePickerBridge; sketch: DisplaySketchBridge }): JSX.Element {
  const question = createMemo(() => displayQuestionOf(props.sessionId));
  createEffect(() => question()?.promptId, () => queueMicrotask(noteDisplayQuestionChange), { defer: true });
  const questions = () => {
    const prompt = question();
    return prompt && props.sessionId ? [{ sessionId: props.sessionId, prompt }] : [];
  };
  const paneItems = () => {
    if (props.sessionId === null) return [];
    const paneItem = paneItemOf(displayOf(props.sessionId), sessionDocsOf(props.sessionId), displayClosedAtOf(props.sessionId));
    return paneItem === null ? [] : [paneItem];
  };
  const resetKey = () => `${props.sessionId ?? ''}:${paneItems()[0]?.key ?? ''}`;
  return (
    <DisplayPickerShell resetKey={resetKey()} picker={props.picker}>
      <SessionSecretRequest sessionId={props.sessionId} />
      <For each={questions()} keyed={(item) => item.prompt.promptId}>
        {(item) => <TerminalQuestion sessionId={item().sessionId} prompt={item().prompt} />}
      </For>
      <DisplaySketchPad bridge={props.sketch} resetKey={resetKey()} />
      <For each={paneItems()} keyed={(item) => item.key}>
        {(item) => (
          <Switch>
            <Match when={displayOfItem(item())}>
              {(display) => (
                <DisplayReplyShell sessionId={props.sessionId} display={display()}>
                  <DisplayView sessionId={props.sessionId} display={display()} />
                </DisplayReplyShell>
              )}
            </Match>
            <Match when={docOfItem(item())}>{(doc) => <DocCard doc={doc()} onEdit={props.onEditDoc} />}</Match>
          </Switch>
        )}
      </For>
    </DisplayPickerShell>
  );
}

function openDocPaneHost(body: HTMLElement, onClosed: (closedBy: DisplayDocClosedBy) => void): DisplayDocHost {
  const panel = document.createElement('div');
  panel.className = 'doc-editor display-doc-editor';
  panel.tabIndex = -1;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'false');
  const titleId = `display-doc-title-${crypto.randomUUID()}`;
  panel.setAttribute('aria-labelledby', titleId);
  let isClosed = false;
  let afterRequestedClose: (() => void) | null = null;
  let externalCloseHandler: (() => void) | null = null;
  let closeRequestHandler: ((afterClose: () => void, isStillWanted: () => boolean) => void) | null = null;
  const close = (closedBy?: DocCloseCause): void => {
    if (isClosed) return;
    isClosed = true;
    if (document.fullscreenElement === panel) void document.exitFullscreen();
    externalCloseHandler?.();
    panel.remove();
    const afterClose = afterRequestedClose;
    afterRequestedClose = null;
    if (closedBy === 'operator') { onClosed('operator'); return; }
    if (afterClose) { afterClose(); return; }
    onClosed('another-opener');
  };
  body.append(panel);
  return {
    panel,
    titleId,
    close,
    isClosed: () => isClosed,
    onExternalClose: (handler) => { externalCloseHandler = handler; },
    onCloseRequest: (handler) => { closeRequestHandler = handler; },
    requestClose: (afterClose: () => void) => {
      if (isClosed) { afterClose(); return; }
      afterRequestedClose = afterClose;
      if (!closeRequestHandler) { close(); return; }
      closeRequestHandler(() => {}, () => afterRequestedClose !== null);
    },
    cancelCloseRequest: () => { afterRequestedClose = null; },
  };
}

export function mountDisplayPane(slots: DisplayPaneSlots, readSessionId: () => string | null, actions: DisplayPaneActions): { syncDocEditor: () => void } {
  const { syncDocEditor, editShownDoc, closeDocEditorThen } = createDisplayDocEditor((onClosed) => openDocPaneHost(slots.body, onClosed), readSessionId, actions.onClose);
  const picker = createDisplayPickerBridge(readSessionId);
  const sketch = createDisplaySketchBridge(readSessionId);
  mountIsland(slots.trailSlot, () => <DisplayPaneTrail sessionId={readSessionId()} picker={picker} sketch={sketch} onClose={() => closeDocEditorThen(() => { picker.reset(); sketch.reset(); actions.onClose(); })} />);
  mountIsland(slots.body, () => <DisplayPaneContent sessionId={readSessionId()} onEditDoc={editShownDoc} picker={picker} sketch={sketch} />);
  return { syncDocEditor };
}
