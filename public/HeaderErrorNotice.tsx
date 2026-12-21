import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { InstallFailureKind, NoticeTone } from '#shared/contracts/control-messages.ts';
import { Button } from './ui/Button.tsx';
import { Notice } from './ui/Notice.tsx';
import { mountIsland } from './ui/island.ts';
import type { NoticeShownPayload } from './ui/notice-core.ts';
import type { createSyncedSignal } from './ui/store-signal.ts';

type SyncedSignal<Value> = ReturnType<typeof createSyncedSignal<Value>>;

export interface HeaderErrorNoticeAction {
  label: string;
  run: () => void;
}

export interface HeaderErrorNoticeState {
  shown: boolean;
  source: string;
  message: string;
  tone: NoticeTone;
  action: HeaderErrorNoticeAction | null;
  reported: { source: string; kind?: InstallFailureKind } | undefined;
}

interface HeaderErrorNoticeHandlers {
  onDismiss: () => void;
  onShown: (payload: NoticeShownPayload) => void;
}

function HeaderErrorNotice(props: {
  state: SyncedSignal<HeaderErrorNoticeState>;
  meta: SyncedSignal<string>;
  handlers: HeaderErrorNoticeHandlers;
  noticeRef: (element: HTMLDivElement) => void;
}): JSX.Element {
  const current = () => props.state.read();
  return (
    <Notice
      ref={props.noticeRef}
      id="header-error-notice"
      dismissLabel="Dismiss"
      onDismiss={() => props.handlers.onDismiss()}
      onShown={(payload) => props.handlers.onShown(payload)}
      shown={current().shown}
      tone={current().tone}
      meta={props.meta.read()}
      reported={current().reported}
      text={current().shown ? <><strong>{current().source}</strong>{` ${current().message}`}</> : ''}
      actions={current().action
        ? (
          <Show when={current().action}>
            {(action) => (
              <Button
                variant="secondary"
                size="small"
                label={action().label}
                action="header-status-action"
                onClick={() => action().run()}
              />
            )}
          </Show>
        )
        : undefined}
    />
  );
}

export function mountHeaderErrorNotice(
  stack: HTMLElement,
  state: SyncedSignal<HeaderErrorNoticeState>,
  meta: SyncedSignal<string>,
  handlers: HeaderErrorNoticeHandlers,
): void {
  let noticeElement: HTMLDivElement | undefined;
  mountIsland(
    stack,
    () => (
      <HeaderErrorNotice
        state={state}
        meta={meta}
        handlers={handlers}
        noticeRef={(element) => { noticeElement = element; }}
      />
    ),
    { lifecycleHost: document.documentElement },
  );
  if (noticeElement && stack.firstElementChild !== noticeElement) stack.prepend(noticeElement);
}
