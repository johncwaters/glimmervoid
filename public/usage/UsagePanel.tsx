import { For, Show, createProjection } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { EmptyState } from '../ui/EmptyState.tsx';
import { mountIsland } from '../ui/island.ts';
import { SectionHeading } from '../ui/SectionHeading.tsx';
import type { createSyncedSignal } from '../ui/store-signal.ts';
import { Message } from '../ui/Message.tsx';
import { CoverageTable } from './CoverageTable.tsx';
import { LimitCard, LimitLegend } from './LimitCard.tsx';
import { RunningTable } from './RunningTable.tsx';
import { SpendSection } from './SpendSection.tsx';
import { UsageHeader } from './UsageHeader.tsx';
import { NO_LIMITS_TEXT } from './usage-view-core.ts';
import type { BreakdownTab, UsagePanelView, UsageRangeKey, UsageRefreshStatus } from './usage-view-core.ts';

type SyncedSignal<Value> = ReturnType<typeof createSyncedSignal<Value>>;

export interface UsagePanelState {
  view: SyncedSignal<UsagePanelView>;
  refresh: SyncedSignal<UsageRefreshStatus>;
  nowMs: SyncedSignal<number>;
}

interface UsagePanelActions {
  refreshReport: () => void;
  selectRange: (rangeKey: UsageRangeKey) => void;
  selectBreakdown: (tab: BreakdownTab) => void;
  openSession: (sessionId: string) => void;
}

function reconcileKeyOf(item: { key?: unknown; id?: unknown }): unknown {
  return item?.key ?? item?.id;
}

function UsagePanel(props: { state: UsagePanelState; actions: UsagePanelActions }): JSX.Element {
  const view = createProjection<UsagePanelView>(() => props.state.view.read(), props.state.view.peek(), { key: reconcileKeyOf });
  const readCards = () => view.limitCards.filter((card) => card.noReadingText === '');
  const unreadCards = () => view.limitCards.filter((card) => card.noReadingText !== '');
  const nowMs = () => props.state.nowMs.read();
  return (
    <div class="usage-content">
      <UsageHeader scanTs={view.scanTs} nowMs={nowMs()} refresh={props.state.refresh.read()} onRefresh={props.actions.refreshReport} />
      <Show when={view.unavailableText === null} fallback={<Message tone="error" text={view.unavailableText} />}>
        <section class="usage-section">
          <SectionHeading level={2} title="Limits" hint="updated when an agent runs a turn" />
          <LimitLegend />
          <Show when={view.limitCards.length > 0} fallback={<EmptyState text={NO_LIMITS_TEXT} />}>
            <div class="usage-limits-grid">
              <For each={readCards()} keyed={(card) => card.key}>{(card) => <LimitCard card={card()} nowMs={nowMs()} />}</For>
              <Show when={unreadCards().length > 0}>
                <div class="usage-limits-unread">
                  <For each={unreadCards()} keyed={(card) => card.key}>{(card) => <LimitCard card={card()} nowMs={nowMs()} />}</For>
                </div>
              </Show>
            </div>
          </Show>
          <Show when={view.missingLimitsNote}>{(note) => <p class="usage-note">{note()}</p>}</Show>
        </section>
        <section class="usage-section">
          <SectionHeading level={2} title="Running now" hint="supervised sessions, last hour first" />
          <RunningTable rows={view.runningRows} onOpenSession={props.actions.openSession} />
        </section>
        <Show when={view.warning}>{(warning) => <Message tone="warning" text={warning()} />}</Show>
        <Show when={view.spend}>
          {(spend) => <SpendSection spend={spend()} onSelectRange={props.actions.selectRange} onSelectBreakdown={props.actions.selectBreakdown} />}
        </Show>
        <Show when={view.coverage}>
          {(coverage) => (
            <section class="usage-section">
              <SectionHeading level={2} title="Coverage" hint="what this tab can read" />
              <CoverageTable rows={coverage()} nowMs={nowMs()} />
            </section>
          )}
        </Show>
        <Show when={view.isScanning}>
          <EmptyState title="Scanning local transcripts" text="Usage figures appear once the first scan pass completes." />
        </Show>
      </Show>
    </div>
  );
}

export function mountUsagePanelIsland(host: HTMLElement, state: UsagePanelState, actions: UsagePanelActions): void {
  mountIsland(host, () => <UsagePanel state={state} actions={actions} />);
}
