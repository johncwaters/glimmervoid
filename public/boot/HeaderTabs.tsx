import { Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createLineIcon } from '../svg-dom.ts';
import { Tabs } from '../ui/Tabs.tsx';
import { availableHeaderTabsOf } from './header-tabs-core.ts';
import type { HeaderTab, HeaderTabsState } from './header-tabs-core.ts';

interface HeaderTabsProps {
  state: () => HeaderTabsState;
  onKeySelect: (view: string) => void;
  onClickSelect: (view: string) => void;
  onDragStart: (view: string, event: DragEvent) => void;
  onDragOver: (view: string, event: DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (view: string, event: DragEvent) => void;
  onDragEnd: () => void;
}

export function HeaderTabs(props: HeaderTabsProps): JSX.Element {
  const availableTabs = createMemo(() => availableHeaderTabsOf(props.state().tabs));
  return (
    <Tabs<HeaderTab>
      listId="header-tabs"
      listClass="header-tabs"
      listLabel="Primary views"
      items={availableTabs()}
      activeValue={props.state().activeView}
      onChange={props.onKeySelect}
      onClickSelect={props.onClickSelect}
      triggerClass="header-tab"
      drag={{
        dropTargetValue: props.state().dropTargetView,
        onDragStart: props.onDragStart,
        onDragOver: props.onDragOver,
        onDragLeave: props.onDragLeave,
        onDrop: props.onDrop,
        onDragEnd: props.onDragEnd,
      }}
      renderTrigger={(tab) => (
        <>
          {tab().iconUrl === null ? createLineIcon(tab().iconPath) : <img class="pack-tab-icon" src={tab().iconUrl ?? ''} alt="" decoding="async" referrerpolicy="no-referrer" />}
          {tab().label}
          <Show when={tab().hasAttention}>
            <span
              id={`tab-${tab().value}-activity`}
              class={tab().isAttentionActive ? 'tab-activity active' : 'tab-activity'}
              data-attention={tab().attentionLevel ?? undefined}
              aria-hidden="true"
            />
          </Show>
        </>
      )}
    />
  );
}
