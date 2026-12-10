import type { JSX } from '@solidjs/web';
import { For, Match, Switch } from 'solid-js';
import type { DisplayBlock, SessionDisplay } from '#shared/contracts/session-displays.ts';
import { displaysOf } from '../state/collections/session-displays.ts';
import { HIDE_PANE_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { displayCellText, shareOfLargest } from './display-pane-core.ts';

type StatsBlock = Extract<DisplayBlock, { kind: 'stats' }>;
type TableBlock = Extract<DisplayBlock, { kind: 'table' }>;
type BarsBlock = Extract<DisplayBlock, { kind: 'bars' }>;

interface DisplayPaneSlots {
  titleSlot: HTMLElement;
  trailSlot: HTMLElement;
  body: HTMLElement;
}

interface DisplayPaneActions {
  onHide: () => void;
}

function StatsView(props: { block: StatsBlock }): JSX.Element {
  return (
    <div class="display-stats">
      <For each={props.block.stats}>
        {(stat) => (
          <div class="display-stat">
            <span class="display-stat-value">{displayCellText(stat.value)}</span>
            <span class="display-stat-label">{stat.label}</span>
            <span class="display-stat-change" data-tone={stat.tone ?? 'neutral'} hidden={stat.change === undefined}>{stat.change ?? ''}</span>
          </div>
        )}
      </For>
    </div>
  );
}

function TableView(props: { block: TableBlock }): JSX.Element {
  return (
    <div class="display-table-scroll">
      <table class="display-table">
        <thead>
          <tr><For each={props.block.columns}>{(column) => <th>{column}</th>}</For></tr>
        </thead>
        <tbody>
          <For each={props.block.rows}>
            {(row) => (
              <tr>
                <For each={props.block.columns}>
                  {(_column, columnIndex) => {
                    const cell = () => row[columnIndex()] ?? '';
                    return <td data-numeric={typeof cell() === 'number' ? '' : undefined}>{displayCellText(cell())}</td>;
                  }}
                </For>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
}

function BarsView(props: { block: BarsBlock }): JSX.Element {
  const largestValue = () => Math.max(...props.block.bars.map((bar) => bar.value));
  return (
    <div class="display-bars">
      <For each={props.block.bars}>
        {(bar) => (
          <div class="display-bar">
            <span class="display-bar-label">{bar.label}</span>
            <svg class="display-bar-track" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
              <rect class="display-bar-fill" width={shareOfLargest(bar.value, largestValue()) * 100} height="10" rx="1" />
            </svg>
            <span class="display-bar-value">{displayCellText(bar.value)}</span>
          </div>
        )}
      </For>
    </div>
  );
}

function BlockView(props: { block: DisplayBlock }): JSX.Element {
  return (
    <Switch>
      <Match when={props.block.kind === 'stats' ? props.block : undefined}>{(block) => <StatsView block={block()} />}</Match>
      <Match when={props.block.kind === 'table' ? props.block : undefined}>{(block) => <TableView block={block()} />}</Match>
      <Match when={props.block.kind === 'bars' ? props.block : undefined}>{(block) => <BarsView block={block()} />}</Match>
    </Switch>
  );
}

function DisplayCard(props: { display: SessionDisplay }): JSX.Element {
  return (
    <section class="display-card" aria-label={props.display.title}>
      <h3 class="display-card-title">{props.display.title}</h3>
      <For each={props.display.blocks}>{(block) => <BlockView block={block} />}</For>
    </section>
  );
}

function DisplayList(props: { sessionId: string | null }): JSX.Element {
  const displays = () => (props.sessionId === null ? [] : displaysOf(props.sessionId));
  return (
    <div class="display-list">
      <For each={displays()} keyed={(display) => display.id}>{(display) => <DisplayCard display={display()} />}</For>
    </div>
  );
}

export function mountDisplayPane(slots: DisplayPaneSlots, readSessionId: () => string | null, actions: DisplayPaneActions): void {
  slots.titleSlot.textContent = 'Display';
  mountIsland(slots.trailSlot, () => <Button variant="icon" size="small" label="Hide display" icon={createLineIcon(HIDE_PANE_ICON_PATH, '1.5')} action="hide-session-display" onClick={() => actions.onHide()} />);
  mountIsland(slots.body, () => <DisplayList sessionId={readSessionId()} />);
}
