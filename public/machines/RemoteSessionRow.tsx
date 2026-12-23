import { createEffect, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { stateChip } from '../dom-helpers.ts';
import { AgentMark } from '../session-card/AgentMark.tsx';
import { paintStatusIcon } from '../status-icon.ts';
import type { RemoteRowModel } from './machines-core.ts';
import { remoteRowDisplay } from './remote-row-core.ts';

export function RemoteSessionRow(props: { row: RemoteRowModel }): JSX.Element {
  let glyphElement!: HTMLSpanElement;
  const display = createMemo(() => remoteRowDisplay(props.row, stateChip(props.row.session.state)));
  createEffect(() => display().glyphIcon, (icon) => { paintStatusIcon(glyphElement, icon); });
  return (
    <li class="session-row-item remote-session" aria-label={display().accessibleLabel} data-owned={display().owned} data-needs-operator={display().needsOperator}>
      <div class="session-row" data-state={display().state} data-last-known-state={display().lastKnownState} aria-hidden="true">
        <span ref={(element) => { glyphElement = element; }} class="session-row-glyph" />
        <span class="session-row-main">
          <span class="session-row-title">
            <AgentMark class="session-row-agent" agentId={display().agent} />
            <span class="session-row-name">{display().title}</span>
          </span>
          <span class="session-row-meta">
            <span class="session-row-label">{display().statusLabel}</span>
          </span>
        </span>
      </div>
    </li>
  );
}
