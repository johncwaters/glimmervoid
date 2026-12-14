import { For } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { NO_VALUE, agoTextAt } from './usage-view-core.ts';
import type { CoverageRowView } from './usage-view-core.ts';

export function CoverageTable(props: { rows: readonly CoverageRowView[]; nowMs: number }): JSX.Element {
  return (
    <div class="usage-table-scroll">
      <table class="usage-table usage-coverage-table">
        <thead>
          <tr>
            <th scope="col">Agent</th>
            <th scope="col">Transcripts</th>
            <th scope="col">Last entry</th>
            <th scope="col">Limits</th>
            <th scope="col">Cost</th>
          </tr>
        </thead>
        <tbody>
          <For each={props.rows} keyed={(row) => row.vendor}>
            {(row) => (
              <tr>
                <td class="usage-coverage-agent">{row().vendorLabel}</td>
                <td class={row().hasFiles ? 'usage-coverage-ok' : 'usage-muted'}>{row().filesText}</td>
                <td class={{ 'usage-muted': row().lastEntryMs === null }}>
                  {row().lastEntryMs === null ? NO_VALUE : agoTextAt(row().lastEntryMs, props.nowMs)}
                </td>
                <td class={{ 'usage-muted': !row().hasLimits }}>{row().limitSourceText}</td>
                <td>{row().costSourceText}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
}
