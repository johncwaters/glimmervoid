import '../hooks-panel.css';
import { Show, createMemo, onSettled, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { hooksNoticeOf } from '../hooks-view-core.ts';
import { hooksSnapshot, onHooksChanged, requestHooksReport } from '../state/collections/hooks.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { HooksBuiltin } from './HooksBuiltin.tsx';
import { HooksList } from './HooksList.tsx';
import { HooksNotes } from './HooksNotes.tsx';
import { HooksTotals } from './HooksTotals.tsx';

export function HooksPage(props: { children: JSX.Element }): JSX.Element {
  const hooks = createSyncedSignal(untrack(hooksSnapshot));
  onSettled(() => {
    const stopListening = onHooksChanged(() => { hooks.update(hooksSnapshot()); });
    requestHooksReport();
    return stopListening;
  });
  const report = createMemo(() => hooks.read().report);
  const notice = createMemo(() => hooksNoticeOf(hooks.read()));
  return (
    <div class="hooks-panel">
      <div class="hooks-content">
        <Show
          when={notice()}
          fallback={
            <>
              <HooksTotals report={report()} />
              {props.children}
              <HooksList report={report()} />
              <HooksBuiltin report={report()} />
              <HooksNotes report={report()} />
            </>
          }
        >
          {(shownNotice) => <p class={shownNotice().className}>{shownNotice().text}</p>}
        </Show>
      </div>
    </div>
  );
}
