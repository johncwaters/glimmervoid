import { For, Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { clock } from '#shared/clock.ts';
import { formatTrailOffset } from './radar/radar-core.ts';
import { isKindHidden, traceRecordBody, TRACE_FILTERABLE_KINDS } from './trace-view-core.ts';
import type { TraceSessionOption, TraceViewRow } from './trace-view-core.ts';
import { ActionStatusLine } from './ui/ActionStatusLine.tsx';
import { Button } from './ui/Button.tsx';
import { CopyButton } from './ui/CopyButton.tsx';
import { Disclosure } from './ui/Disclosure.tsx';
import { EmptyState } from './ui/EmptyState.tsx';
import { mountIsland } from './ui/island.ts';
import { Pressable } from './ui/Pressable.tsx';
import { Select } from './ui/Select.tsx';
import type { createSyncedSignal } from './ui/store-signal.ts';

const SESSION_LABEL_ID = 'trace-session-label';

type SyncedSignal<Value> = ReturnType<typeof createSyncedSignal<Value>>;

export interface TraceTurnContent {
  head: TraceViewRow | null;
  rows: readonly TraceViewRow[];
  hasTrimmedRows: boolean;
  startedAt: number | null;
  metricsText: string;
}

export interface TraceTurnModel {
  content: SyncedSignal<TraceTurnContent>;
}

export interface TracePanelView {
  sessionOptions: readonly TraceSessionOption[];
  selectedSessionId: string | null;
  filePath: string;
  sessionStartedAtMs: number | null;
  failureText: string | null;
  emptyText: string | null;
  showsLoadEarlier: boolean;
}

export interface TracePanelState {
  view: SyncedSignal<TracePanelView>;
  turns: SyncedSignal<readonly TraceTurnModel[]>;
  hiddenKinds: SyncedSignal<readonly string[]>;
}

interface TracePanelActions {
  selectSession: (sessionId: string) => void;
  toggleKind: (kind: string) => void;
  loadEarlier: () => void;
}

function TraceRow(props: { row: TraceViewRow; startedAt: number | null; hiddenKinds: readonly string[]; class?: string; children?: JSX.Element }): JSX.Element {
  return (
    <Disclosure
      class={props.class ? `trace-row ${props.class}` : 'trace-row'}
      summaryClass="trace-row-summary"
      bodyClass="trace-row-body"
      dataAttributes={{
        'data-kind': props.row.kind,
        'data-tone': props.row.tone,
        'data-hidden': isKindHidden(props.hiddenKinds, props.row.kind) ? '' : undefined,
      }}
      summary={
        <>
          <span class="trace-offset">{formatTrailOffset(props.startedAt, props.row.record.ts)}</span>
          <span class="trace-kind">{props.row.tag}</span>
          <span class="trace-row-label">{props.row.text}</span>
          <For each={props.row.badges}>{(badge) => <span class="trace-badge" data-badge={badge}>{badge}</span>}</For>
          {props.children}
        </>
      }
      body={() => {
        const text = traceRecordBody(props.row.record);
        return (
          <>
            <CopyButton size="small" action="copy-trace-body" text={() => text} />
            <pre class="trace-row-pre">{text}</pre>
          </>
        );
      }}
    />
  );
}

function TraceTurnSection(props: { model: TraceTurnModel; hiddenKinds: readonly string[] }): JSX.Element {
  const content = () => props.model.content.read();
  return (
    <section class="trace-turn">
      <Show
        when={content().head}
        fallback={
          <h2 class="trace-leading-title">
            <span class="trace-leading-label">Before first prompt</span>
            <span class="trace-turn-metrics">{content().metricsText}</span>
          </h2>
        }
      >
        {(head) => (
          <TraceRow row={head()} startedAt={content().startedAt} hiddenKinds={props.hiddenKinds} class="trace-turn-head">
            <span class="trace-turn-metrics">{content().metricsText}</span>
          </TraceRow>
        )}
      </Show>
      <Show when={content().hasTrimmedRows}>
        <p class="trace-trimmed">Earlier rows trimmed</p>
      </Show>
      <div class="trace-rows">
        <For each={content().rows}>
          {(row) => <TraceRow row={row} startedAt={content().startedAt} hiddenKinds={props.hiddenKinds} />}
        </For>
      </div>
    </section>
  );
}

function TraceHeader(props: { state: TracePanelState; actions: TracePanelActions; setRowsExpanded: (isExpanded: boolean) => void }): JSX.Element {
  const view = () => props.state.view.read();
  const sessionChoices = createMemo(() => view().sessionOptions.map((option) => ({ value: option.id, label: option.label })));
  return (
    <section class="trace-section">
      <div class="trace-section-head">
        <h2 class="trace-section-title">Session trace</h2>
        <span class="trace-section-hint">Bodies load from the local trace file only when requested.</span>
      </div>
      <div class="trace-controls">
        <div class="trace-session-field">
          <span class="trace-session-label" id={SESSION_LABEL_ID}>Session</span>
          <Select
            labelledBy={SESSION_LABEL_ID}
            options={sessionChoices()}
            value={view().selectedSessionId}
            disabled={view().sessionOptions.length === 0}
            onChange={(sessionId) => props.actions.selectSession(sessionId)}
          />
        </div>
        <code class="trace-path">{view().filePath}</code>
        <Show when={view().sessionStartedAtMs !== null}>
          <span class="trace-session-start">Started {clock.format(view().sessionStartedAtMs ?? 0, 'date-time')}</span>
        </Show>
      </div>
      <div class="trace-filters">
        <For each={TRACE_FILTERABLE_KINDS}>
          {(filter) => (
            <Pressable
              class="trace-filter"
              text={filter.label}
              aria-pressed={isKindHidden(props.state.hiddenKinds.read(), filter.kind) ? 'false' : 'true'}
              onClick={() => props.actions.toggleKind(filter.kind)}
            />
          )}
        </For>
        <Button variant="quiet" label="Expand all" action="expand-all-trace-rows" onClick={() => props.setRowsExpanded(true)} />
        <Button variant="quiet" label="Collapse all" action="collapse-all-trace-rows" onClick={() => props.setRowsExpanded(false)} />
      </div>
      <ActionStatusLine tone={view().failureText ? 'error' : null} text={view().failureText ?? ''} class="trace-status" />
    </section>
  );
}

function TracePanel(props: { state: TracePanelState; actions: TracePanelActions }): JSX.Element {
  let turnsElement: HTMLDivElement | undefined;
  const view = () => props.state.view.read();
  const setRowsExpanded = (isExpanded: boolean) => {
    for (const details of turnsElement?.querySelectorAll('details') ?? []) details.open = isExpanded;
  };
  return (
    <div class="trace-panel">
      <div class="trace-content">
        <TraceHeader state={props.state} actions={props.actions} setRowsExpanded={setRowsExpanded} />
        <Show when={view().emptyText === null} fallback={<EmptyState text={view().emptyText ?? ''} variant="boxed" />}>
          <Show when={view().showsLoadEarlier}>
            <div class="trace-earlier-wrap">
              <Button variant="secondary" label="Load earlier" action="load-earlier-trace" onClick={() => props.actions.loadEarlier()} />
            </div>
          </Show>
          <div class="trace-turns" ref={(element) => { turnsElement = element; }}>
            <For each={props.state.turns.read()}>
              {(model) => <TraceTurnSection model={model} hiddenKinds={props.state.hiddenKinds.read()} />}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}

export function mountTracePanelIsland(host: HTMLElement, state: TracePanelState, actions: TracePanelActions): void {
  mountIsland(host, () => <TracePanel state={state} actions={actions} />);
}
