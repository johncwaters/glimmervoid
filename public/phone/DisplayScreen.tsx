import type { JSX } from '@solidjs/web';
import { Show, onCleanup } from 'solid-js';
import { mountDisplayPane } from '../focus-view/DisplayPane.tsx';
import { closeShownDisplay, hasHiddenDisplay, showDisplayView, shownDisplayItemOf } from '../focus-view/shown-display.ts';
import { createQuietVoidBackdrop } from '../onboarding/QuietVoidBackdrop.tsx';
import { findSessionUi, sessionName } from '../session-card/card-registry.ts';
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

function closeDisplayOfScreen(): void {
  const sessionId = shownSession.peek()?.id;
  if (sessionId) closeShownDisplay(sessionId);
}

function StarrySky(): JSX.Element {
  const backdrop = createQuietVoidBackdrop();
  onCleanup(backdrop.stop);
  return backdrop.element;
}

function NoDisplay(props: { sessionId: string | null }): JSX.Element {
  return (
    <>
      <StarrySky />
      <Show
        when={props.sessionId}
        fallback={<EmptyState variant="centered" text="No session selected" actions={<Button variant="secondary" label="Open Focus" action="open-focus" onClick={() => showPhoneScreen('board')} />} />}
      >
        {(sessionId) => (
          <Show when={hasHiddenDisplay(sessionId())} fallback={<EmptyState variant="centered" text="Nothing on display" />}>
            <EmptyState variant="centered" text="Display closed" actions={<Button variant="secondary" label="Show" action="show-session-display" onClick={() => showDisplayView(sessionId(), 'last')} />} />
          </Show>
        )}
      </Show>
    </>
  );
}

function DisplayScreen(props: { slots: Partial<DisplayScreenSlots> }): JSX.Element {
  const isNothingShown = () => {
    const session = shownSession.read();
    return session === null || shownDisplayItemOf(session.id) === null;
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
          <NoDisplay sessionId={shownSession.read()?.id ?? null} />
        </Show>
      </div>
    </>
  );
}

function mountDisplayScreen(panel: HTMLElement): void {
  const slots: Partial<DisplayScreenSlots> = {};
  mountIsland(panel, () => <DisplayScreen slots={slots} />);
  syncDocEditor = mountDisplayPane(slots as DisplayScreenSlots, () => shownSession.read()?.id ?? null, { onClose: closeDisplayOfScreen }).syncDocEditor;
}

function refreshDisplayScreen(): void {
  const sessionId = getPhoneSessionId();
  const ui = sessionId ? findSessionUi(sessionId) : null;
  shownSession.update(sessionId && ui ? { id: sessionId, name: sessionName(ui) } : null);
  syncDocEditor();
}

export const view: ViewModule<HTMLElement> = { mount: mountDisplayScreen, refresh: refreshDisplayScreen };
