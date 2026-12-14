import type { JSX } from '@solidjs/web';
import { Show, onCleanup } from 'solid-js';
import { mountDisplayPane } from '../focus-view/DisplayPane.tsx';
import { paneItemOf } from '../focus-view/display-pane-core.ts';
import { createQuietVoidBackdrop } from '../onboarding/QuietVoidBackdrop.tsx';
import { findSessionUi, sessionName } from '../session-card/card-registry.ts';
import sessionDisplayCloseAction from '../state/actions/session-display-close.ts';
import { sessionDocsOf } from '../state/collections/session-docs.ts';
import { displayClosedAtOf, displayOf } from '../state/collections/session-displays.ts';
import { Button } from '../ui/Button.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { ViewModule } from '../view-registry-core.ts';
import { getPhoneSessionId, showPhoneScreen } from './phone-shell-gate.ts';

interface ShownSession {
  id: string;
  name: string;
}

interface DisplayScreenSlots {
  titleSlot: HTMLElement;
  trailSlot: HTMLElement;
  body: HTMLElement;
}

const shownSession = createSyncedSignal<ShownSession | null>(null);
let syncDocEditor = (): void => {};

function shownItemOf(sessionId: string) {
  return paneItemOf(displayOf(sessionId), sessionDocsOf(sessionId), displayClosedAtOf(sessionId));
}

function closeShownDisplay(): void {
  const sessionId = shownSession.peek()?.id;
  if (!sessionId) return;
  const shownItem = shownItemOf(sessionId);
  if (shownItem) void sessionDisplayCloseAction({ sessionId, shownAt: shownItem.at });
}

function StarrySky(): JSX.Element {
  const backdrop = createQuietVoidBackdrop();
  onCleanup(backdrop.stop);
  return backdrop.element;
}

function NoDisplay(props: { hasSession: boolean }): JSX.Element {
  return (
    <>
      <StarrySky />
      <Show
        when={props.hasSession}
        fallback={<EmptyState variant="centered" text="No session selected" actions={<Button variant="secondary" label="Open Focus" action="open-focus" onClick={() => showPhoneScreen('board')} />} />}
      >
        <EmptyState variant="centered" text="Nothing on display" actions={<Button variant="secondary" label="Open session" action="open-session" onClick={() => showPhoneScreen('terminal')} />} />
      </Show>
    </>
  );
}

function DisplayScreen(props: { slots: Partial<DisplayScreenSlots> }): JSX.Element {
  const isNothingShown = () => {
    const session = shownSession.read();
    return session === null || shownItemOf(session.id) === null;
  };
  return (
    <>
      <div class="phone-display-bar" hidden={shownSession.read() === null}>
        <span ref={(titleSlot) => { props.slots.titleSlot = titleSlot; }} class="phone-display-session">{shownSession.read()?.name}</span>
        <div ref={(trailSlot) => { props.slots.trailSlot = trailSlot; }} class="phone-display-trail" data-empty={isNothingShown() ? '' : undefined} />
      </div>
      <div ref={(body) => { props.slots.body = body; }} class="pane-body phone-display-body" hidden={isNothingShown()} />
      <div class="phone-display-empty" hidden={!isNothingShown()}>
        <Show when={isNothingShown()}>
          <NoDisplay hasSession={shownSession.read() !== null} />
        </Show>
      </div>
    </>
  );
}

function mountDisplayScreen(panel: HTMLElement): void {
  const slots: Partial<DisplayScreenSlots> = {};
  mountIsland(panel, () => <DisplayScreen slots={slots} />);
  syncDocEditor = mountDisplayPane(slots as DisplayScreenSlots, () => shownSession.read()?.id ?? null, { onClose: closeShownDisplay }).syncDocEditor;
}

function refreshDisplayScreen(): void {
  const sessionId = getPhoneSessionId();
  const ui = sessionId ? findSessionUi(sessionId) : null;
  shownSession.update(sessionId && ui ? { id: sessionId, name: sessionName(ui) } : null);
  syncDocEditor();
}

export const view: ViewModule<HTMLElement> = { mount: mountDisplayScreen, refresh: refreshDisplayScreen };
