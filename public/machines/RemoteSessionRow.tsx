import { Match, Show, Switch, createEffect, createMemo } from 'solid-js';
import { Dynamic } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import { stateChip } from '../dom-helpers.ts';
import { AgentMark } from '../session-card/AgentMark.tsx';
import { removeActionLabel } from '../session-card/agent-core.ts';
import { sessionRowClassName } from '../session-row/core/session-row-core.ts';
import { paintStatusIcon } from '../status-icon.ts';
import { CLOSE_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { MachineMark } from './MachineMark.tsx';
import { isRowPressable } from './machines-core.ts';
import type { RemoteRowView } from './machines-core.ts';
import { remoteRowDisplay } from './remote-row-core.ts';

interface RemoteSessionRowProps {
  view: RemoteRowView;
  itemTag: 'li' | 'div';
  isTabStop?: boolean;
  onPress: () => void;
  onRemove: () => void;
  rowRef: (row: HTMLButtonElement) => void;
  itemRef: (item: HTMLElement) => void;
}

function RemoteRowParts(props: { view: RemoteRowView; display: ReturnType<typeof remoteRowDisplay> }): JSX.Element {
  let glyphElement!: HTMLSpanElement;
  createEffect(() => props.display.glyphIcon, (icon) => { paintStatusIcon(glyphElement, icon); });
  return (
    <>
      <span ref={(element) => { glyphElement = element; }} class="session-row-glyph" aria-hidden="true" />
      <span class="session-row-main">
        <span class="session-row-title">
          <AgentMark class="session-row-agent" agentId={props.display.agent} />
          <span class="session-row-name">{props.display.title}</span>
        </span>
        <span class="session-row-meta">
          <MachineMark mark={props.view.mark} />
          <span class="session-row-label">{props.display.statusLabel}</span>
        </span>
      </span>
    </>
  );
}

export function RemoteSessionRow(props: RemoteSessionRowProps): JSX.Element {
  const display = createMemo(() => remoteRowDisplay(props.view, stateChip(props.view.session.state, props.view.session.awaitingBackgroundTasks === true)));
  const isInRail = () => props.itemTag === 'div';
  const isLastKnown = () => display().lastKnown !== undefined;
  const isPressable = () => isRowPressable(props.view.mark);
  return (
    <Dynamic
      component={props.itemTag}
      ref={(item: HTMLElement) => props.itemRef(item)}
      class="session-row-item remote-session"
      role={isInRail() && !isPressable() ? 'option' : undefined}
      aria-disabled={isInRail() && !isPressable() ? 'true' : undefined}
      aria-label={!isPressable() ? display().accessibleLabel : undefined}
      data-owned={display().owned}
      data-viewed={String(props.view.isViewed)}
      data-last-known={display().lastKnown}
      data-pressable={isPressable() ? '' : undefined}
      data-needs-operator={display().needsOperator}
    >
      <Switch>
        <Match when={!isPressable()}>
          <div class="session-row" data-state={display().state} data-monitoring={display().isMonitoring ? '' : undefined} aria-hidden="true"><RemoteRowParts view={props.view} display={display()} /></div>
        </Match>
        <Match when={isPressable()}>
          <Pressable
            ref={(row) => props.rowRef(row)}
            class={sessionRowClassName(false, props.view.isViewed)}
            data-id={props.view.key}
            data-state={display().state}
            data-monitoring={display().isMonitoring ? '' : undefined}
            role={isInRail() ? 'option' : undefined}
            tabindex={isInRail() ? (props.isTabStop ? '0' : '-1') : undefined}
            aria-selected={isInRail() ? (props.isTabStop ? 'true' : 'false') : undefined}
            aria-label={display().accessibleLabel}
            onClick={() => props.onPress()}
          >
            <RemoteRowParts view={props.view} display={display()} />
          </Pressable>
          <Show when={!isLastKnown()}>
            <Pressable
              class="ui-button"
              data-variant="icon"
              data-size="small"
              data-action="remove-session"
              aria-label={removeActionLabel(props.view.session.agent)}
              tabindex={isInRail() ? '-1' : undefined}
              onClick={(event) => {
                event.stopPropagation();
                props.onRemove();
              }}
            >
              {createLineIcon(CLOSE_ICON_PATH)}
            </Pressable>
          </Show>
        </Match>
      </Switch>
    </Dynamic>
  );
}
