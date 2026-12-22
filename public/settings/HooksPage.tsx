import '../hooks-panel.css';
import { For, Show, createMemo, onSettled, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { hooksNoticeOf } from '../hooks-view-core.ts';
import { hooksSnapshot, onHooksChanged, requestHooksReport } from '../state/collections/hooks.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { HookEditor } from './HookEditor.tsx';
import { HooksBuiltin } from './HooksBuiltin.tsx';
import { HooksList } from './HooksList.tsx';
import { HooksNotes } from './HooksNotes.tsx';
import { HooksTotals } from './HooksTotals.tsx';
import { hookEditor } from './hook-editor-state.ts';
import { Message } from '../ui/Message.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';

export function HooksPage(): JSX.Element {
  const hooks = createSyncedSignal(untrack(hooksSnapshot));
  onSettled(() => {
    const stopListening = onHooksChanged(() => { hooks.update(hooksSnapshot()); });
    requestHooksReport();
    return stopListening;
  });
  const report = createMemo(() => hooks.read().report);
  const openEditors = createMemo(() => [hookEditor.read()].filter((editor) => editor !== null));
  const notice = createMemo(() => hooksNoticeOf(hooks.read()));
  return (
    <div class="hooks-panel">
      <div class="hooks-content">
        <Show
          when={notice()}
          fallback={
            <>
              <HooksTotals report={report()} />
              <For each={openEditors()} keyed={(editor) => editor.openId}>
                {(editor) => <HookEditor editor={editor()} />}
              </For>
              <HooksList report={report()} />
              <HooksBuiltin report={report()} />
              <HooksNotes report={report()} />
            </>
          }
        >
          {(shownNotice) => (
            <Show when={shownNotice().isLoading} fallback={<Message tone="error" text={shownNotice().text} />}>
              <EmptyState text={shownNotice().text} />
            </Show>
          )}
        </Show>
      </div>
    </div>
  );
}
