import { createEffect, createMemo } from 'solid-js';
import { Dynamic } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import { stateChip } from '../dom-helpers.ts';
import { AgentMark } from '../session-card/AgentMark.tsx';
import { paintStatusIcon } from '../status-icon.ts';
import { MachineMark } from './MachineMark.tsx';
import type { RemoteRowView } from './machines-core.ts';
import { remoteRowDisplay } from './remote-row-core.ts';

export function RemoteSessionRow(props: { view: RemoteRowView; itemTag: 'li' | 'div' }): JSX.Element {
  let glyphElement!: HTMLSpanElement;
  const display = createMemo(() => remoteRowDisplay(props.view, stateChip(props.view.session.state)));
  createEffect(() => display().glyphIcon, (icon) => { paintStatusIcon(glyphElement, icon); });
  return (
    <Dynamic
      component={props.itemTag}
      class="session-row-item remote-session"
      role={props.itemTag === 'div' ? 'option' : undefined}
      aria-disabled={props.itemTag === 'div' ? 'true' : undefined}
      aria-label={display().accessibleLabel}
      data-owned={display().owned}
      data-last-known={display().lastKnown}
      data-needs-operator={display().needsOperator}
    >
      <div class="session-row" data-state={display().state} aria-hidden="true">
        <span ref={(element) => { glyphElement = element; }} class="session-row-glyph" />
        <span class="session-row-main">
          <span class="session-row-title">
            <AgentMark class="session-row-agent" agentId={display().agent} />
            <span class="session-row-name">{display().title}</span>
          </span>
          <span class="session-row-meta">
            <MachineMark mark={props.view.mark} />
            <span class="session-row-label">{display().statusLabel}</span>
          </span>
        </span>
      </div>
    </Dynamic>
  );
}
