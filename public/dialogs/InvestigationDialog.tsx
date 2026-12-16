import { For, Show, createEffect, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { formatAgo } from '../poll-ago.ts';
import { formatTrailOffset, trailContentKey, trailStatusText, trailTimelineRows } from '../radar/radar-core.ts';
import type { InvestigationView } from '../radar/radar-core.ts';
import { Button } from '../ui/Button.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { mountIsland } from '../ui/island.ts';
import type { createSyncedSignal } from '../ui/store-signal.ts';

type SyncedSignal<Value> = ReturnType<typeof createSyncedSignal<Value>>;

interface InvestigationDialogProps {
  titleId: string;
  issueTitle: string;
  projectLabel: string;
  view: SyncedSignal<InvestigationView | null>;
  tick: SyncedSignal<number>;
  onOpenReport: () => void;
  close: () => void;
}

function InvestigationDialogView(props: InvestigationDialogProps): JSX.Element {
  let listElement: HTMLOListElement | undefined;
  let shouldStickToBottom = true;

  const current = () => props.view.read();
  const metaText = () => (props.projectLabel ? `${props.projectLabel}: ${props.issueTitle}` : props.issueTitle);
  const statusTone = () => {
    const view = current();
    return view ? (view.inFlight ? 'live' : 'done') : undefined;
  };
  const statusText = createMemo(() => {
    props.tick.read();
    const view = current();
    return view ? trailStatusText(view, formatAgo(view.startedAt)) : '';
  });
  const summaryLine = () => current()?.summaryLine ?? '';
  const contentKey = createMemo(() => {
    const view = current();
    return view ? trailContentKey(view) : '';
  });
  const rows = createMemo(() => {
    contentKey();
    const view = current();
    return view ? trailTimelineRows(view.steps) : [];
  });
  const hasSteps = () => (current()?.steps.length ?? 0) > 0;
  const isEmptyShown = () => {
    const view = current();
    return view === null || (view.steps.length === 0 && view.inFlight);
  };
  const isReportHidden = () => {
    const view = current();
    return view === null || view.inFlight || !view.verdict;
  };

  createEffect(
    () => contentKey(),
    () => {
      if (listElement && shouldStickToBottom) listElement.scrollTop = listElement.scrollHeight;
    },
  );

  return (
    <>
      <h3 class="dialog-title" id={props.titleId}>Investigation</h3>
      <div class="dialog-report-meta">{metaText()}</div>
      <p class="dialog-trail-status" data-tone={statusTone()}>{statusText()}</p>
      <p class="dialog-trail-summary" hidden={!summaryLine()}>{summaryLine()}</p>
      <ol
        ref={(element) => { listElement = element; }}
        class="dialog-trail-steps"
        hidden={!hasSteps()}
        onScroll={() => {
          if (!listElement) return;
          shouldStickToBottom = listElement.scrollHeight - listElement.scrollTop - listElement.clientHeight < 24;
        }}
      >
        <For each={rows()}>
          {(row) => (
            <li class={`dialog-trail-step dialog-trail-${row.kind}`}>
              <span class="dialog-trail-at">{formatTrailOffset(current()?.startedAt ?? null, row.at)}</span>
              <span class="dialog-trail-detail">
                {row.kind === 'note' ? row.text : `${row.stepCount} ${row.stepCount === 1 ? 'step' : 'steps'}`}
              </span>
            </li>
          )}
        </For>
      </ol>
      <Show when={isEmptyShown()}>
        <EmptyState text="No tool calls yet; the session is reading the issue." />
      </Show>
      <div class="dialog-actions">
        <Button
          variant="secondary"
          label="Open report"
          hidden={isReportHidden()}
          onClick={() => {
            props.close();
            props.onOpenReport();
          }}
        />
        <Button
          variant="secondary"
          label="Close"
          ref={(element) => { requestAnimationFrame(() => element.focus()); }}
          onClick={() => props.close()}
        />
      </div>
    </>
  );
}

export function mountInvestigationDialog(host: HTMLElement, props: InvestigationDialogProps): void {
  mountIsland(host, () => <InvestigationDialogView {...props} />);
}
