import { For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { AgentMark } from '../session-card/AgentMark.tsx';
import { ChartStrip } from './ChartStrip.tsx';
import { Counter } from './Counter.tsx';
import { reportedText } from './usage-view-core.ts';
import type { LimitCardModel } from './limit-cards-core.ts';
import { EmptyState } from '../ui/EmptyState.tsx';

export function UsageAgentMark(props: { markId: string | null; label: string }): JSX.Element {
  return (
    <Show when={props.markId}>
      {(markId) => <AgentMark class="usage-agent-mark" agentId={markId()} label={props.label} />}
    </Show>
  );
}

export function LimitLegend(): JSX.Element {
  return (
    <div class="usage-limit-legend">
      <span class="usage-limit-key"><span class="usage-limit-swatch" data-line="used" />used so far</span>
      <span class="usage-limit-key"><span class="usage-limit-swatch" data-line="pace" />at this pace</span>
      <span class="usage-limit-key"><span class="usage-limit-swatch" data-line="limit" />limit</span>
    </div>
  );
}

export function LimitCard(props: { card: LimitCardModel; nowMs: number }): JSX.Element {
  return (
    <article class="usage-limit-card" data-tone={props.card.tone === 'ok' ? undefined : props.card.tone}>
      <div class="usage-limit-head">
        <UsageAgentMark markId={props.card.markId} label={props.card.vendorLabel} />
        <span class="usage-limit-agent">{props.card.vendorLabel}</span>
        <span class="usage-limit-account">
          <span class="usage-limit-account-dot" ref={(element) => { element.style.background = props.card.accountColour; }} />
          {props.card.accountLabel}
        </span>
        <Show when={props.card.noReadingText}>{(noReadingText) => <span class="usage-limit-source">{noReadingText()}</span>}</Show>
        <Show when={props.card.reportedAtMs}>
          {(reportedAtMs) => (
            <span class="usage-limit-source" data-stale={props.card.isStale ? 'true' : undefined}>
              {reportedText(reportedAtMs(), props.card.isStale, props.nowMs)}
            </span>
          )}
        </Show>
      </div>
      <Show when={props.card.slots.length > 0}>
        <div class="usage-limit-slots">
          <For each={props.card.slots} keyed={(slot) => slot.key}>
            {(slot) => (
              <div class="usage-limit-window">
                <div class="usage-limit-window-head">
                  <span class="usage-limit-window-label">{slot().label}</span>
                  <span class="usage-limit-reset">{slot().resetText}</span>
                  <Counter cells={slot().counterCells} size="small" isWarning={slot().isOverPace} label={`${slot().label} ${slot().usedText} used`} />
                </div>
                <Show when={slot().strip} fallback={<div class="usage-limit-empty"><EmptyState variant="centered" text={slot().emptyText} /></div>}>
                  {(strip) => <ChartStrip geometry={strip()} size="full" label={slot().lineText} />}
                </Show>
                <p class="usage-limit-projection">{slot().lineText}</p>
              </div>
            )}
          </For>
        </div>
      </Show>
    </article>
  );
}
