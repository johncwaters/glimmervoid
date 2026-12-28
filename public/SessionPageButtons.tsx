import { For, Show, createMemo, flush, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { FocusReviewOfferChip } from './focus-view/FocusReviewOfferChip.tsx';
import {
  isSessionPageOpen,
  onSessionPageChange,
  openSessionPage,
  sessionPages,
  toggleSessionPage,
} from './page-registry.ts';
import type { ButtonStyle, SessionPage } from './page-registry.ts';
import { createLineIcon } from './svg-dom.ts';
import { Button } from './ui/Button.tsx';
import { mountIsland } from './ui/island.ts';
import { createSyncedSignal } from './ui/store-signal.ts';

interface SessionPageBarProps {
  buttonStyle: ButtonStyle;
  shownSessionId: () => string | null;
}

function SessionPageBar(props: SessionPageBarProps): JSX.Element {
  const changeVersion = createSyncedSignal(0);

  onSettled(() => {
    changeVersion.update((count) => count + 1);
    return onSessionPageChange((_pageId, sessionId) => {
      if (sessionId !== null && sessionId !== props.shownSessionId()) return;
      changeVersion.update((count) => count + 1);
    });
  });

  const pages = createMemo(() => {
    changeVersion.read();
    return [...sessionPages()];
  });

  const pressPage = (page: SessionPage): void => {
    const sessionId = props.shownSessionId();
    if (!sessionId) return;
    if (props.buttonStyle === 'header') {
      toggleSessionPage(page.id, sessionId);
      return;
    }
    openSessionPage(page.id, sessionId);
  };

  return (
    <For each={pages()}>
      {(page) => {
        const isAvailable = createMemo(() => {
          changeVersion.read();
          const sessionId = props.shownSessionId();
          return sessionId !== null && page.isAvailableFor(sessionId);
        });
        const isDotHidden = createMemo(() => {
          changeVersion.read();
          const sessionId = props.shownSessionId();
          return !isAvailable() || !sessionId || !page.hasUnreadFor(sessionId);
        });
        const isPressed = createMemo(() => {
          changeVersion.read();
          const sessionId = props.shownSessionId();
          return sessionId !== null && isSessionPageOpen(page.id, sessionId);
        });
        return (
          <span
            class="session-page-button"
            data-page={page.id}
            data-slot-held={isAvailable() ? undefined : ''}
            ref={(wrap) => page.attachButton?.(wrap, props.buttonStyle)}
          >
            <Button
              variant="icon"
              size={props.buttonStyle === 'header' ? 'small' : undefined}
              label={page.label}
              icon={createLineIcon(page.iconPath)}
              action={`${props.buttonStyle === 'header' ? 'open' : 'show'}-${page.id}`}
              ariaPressed={isPressed() ? 'true' : 'false'}
              onClick={() => pressPage(page)}
            />
            <span class="session-page-dot" aria-hidden="true" hidden={isDotHidden()} />
          </span>
        );
      }}
    </For>
  );
}

export function createSessionPageButtons({ style }: { style: ButtonStyle }) {
  const element = document.createElement('div');
  element.className = `session-page-bar session-page-bar-${style}`;
  const shownSessionId = createSyncedSignal<string | null>(null);
  mountIsland(
    element,
    () => (
      <>
        <Show when={style === 'header'}>
          <FocusReviewOfferChip
            sessionId={shownSessionId.read()}
            onOpenChanges={(sessionId) => openSessionPage('changes', sessionId)}
          />
        </Show>
        <SessionPageBar buttonStyle={style} shownSessionId={shownSessionId.read} />
      </>
    ),
    { lifecycleHost: document.documentElement },
  );
  return {
    element,
    showSession(sessionId: string | null) {
      shownSessionId.update(() => sessionId);
      flush();
    },
  };
}
