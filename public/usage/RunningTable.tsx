import { For, Show } from 'solid-js';
import { UsageAgentMark } from './LimitCard.tsx';
import type { JSX } from '@solidjs/web';
import { Pressable } from '../ui/Pressable.tsx';
import { ChartStrip } from './ChartStrip.tsx';
import type { RunningRowView } from './usage-view-core.ts';
import { EmptyState } from '../ui/EmptyState.tsx';

export function RunningTable(props: { rows: readonly RunningRowView[]; onOpenSession: (sessionId: string) => void }): JSX.Element {
  return (
    <Show when={props.rows.length > 0} fallback={<EmptyState text="No running sessions have recorded usage yet." />}>
      <div class="usage-table-scroll">
        <table class="usage-table">
          <thead>
            <tr>
              <th scope="col">Session</th>
              <th scope="col">Agent</th>
              <th scope="col">Model</th>
              <th scope="col">Context</th>
              <th scope="col" class="usage-num">Last hour</th>
              <th scope="col" class="usage-num">Session</th>
              <th scope="col" class="usage-num">Cache hit</th>
            </tr>
          </thead>
          <tbody>
            <For each={props.rows} keyed={(row) => row.id}>
              {(row) => (
                <tr>
                  <td>
                    <Pressable class="usage-session-link" text={row().name} onClick={() => props.onOpenSession(row().id)} />
                  </td>
                  <td><span class="usage-agent-cell"><UsageAgentMark markId={row().agentMarkId} label={row().agent} />{row().agent}</span></td>
                  <td class={row().isModelKnown ? 'usage-mono' : 'usage-muted'}>{row().model}</td>
                  <td class={{ 'usage-muted': row().contextStrip === null }}>
                    <Show when={row().contextStrip} fallback={row().contextText}>
                      {(contextStrip) => (
                        <span class="usage-context-cell">
                          <ChartStrip geometry={contextStrip()} size="compact" label={`Context ${row().contextText}`} />
                          <span class="usage-num">{row().contextText}</span>
                        </span>
                      )}
                    </Show>
                  </td>
                  <td class="usage-num">{row().lastHourText}</td>
                  <td class="usage-num">{row().sessionCostText}</td>
                  <td class="usage-num">{row().cacheHitText}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </Show>
  );
}
