import { Tabs as KobalteTabs } from '@kobalte/core/tabs';
import { For, createMemo } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { isClickSelection, isTabListKey, tabChangeSource, tabsDescriptor } from './tabs-core.ts';
import type { TabItem } from './tabs-core.ts';

interface TabsProps<Item extends TabItem> {
  listId: string;
  listClass: string;
  listLabel: string;
  items: readonly Item[];
  activeValue: string;
  onChange: (value: string) => void;
  onClickSelect: (value: string) => void;
  triggerClass: string;
  renderTrigger: (item: Accessor<Item>) => JSX.Element;
  dropTargetValue: string | null;
  onTriggerDragStart: (value: string, event: DragEvent) => void;
  onTriggerDragOver: (value: string, event: DragEvent) => void;
  onTriggerDragLeave: () => void;
  onTriggerDrop: (value: string, event: DragEvent) => void;
  onTriggerDragEnd: () => void;
}

type TabListElementProps = JSX.HTMLAttributes<HTMLDivElement> & { onKeyDown?: (event: KeyboardEvent) => void };

export function Tabs<Item extends TabItem>(props: TabsProps<Item>): JSX.Element {
  let isInsideListKeyDown = false;
  let isInsideTriggerClick = false;
  let pressedValue: string | null = null;
  const descriptor = createMemo(() => tabsDescriptor({ items: props.items, activeValue: props.activeValue }));
  return (
    <KobalteTabs
      as={(rootProps: { children?: JSX.Element }) => rootProps.children}
      value={descriptor().shownValue}
      onChange={(value: string) => {
        if (value === props.activeValue) return;
        const source = tabChangeSource(isInsideListKeyDown, isInsideTriggerClick);
        if (source === 'key') props.onChange(value);
        if (source === 'click') props.onClickSelect(value);
        if (source === 'press') pressedValue = value;
      }}
      activationMode="automatic"
    >
      <KobalteTabs.List
        as={(listProps: TabListElementProps) => (
          <div
            role="tablist"
            {...listProps}
            onKeyDown={(event: KeyboardEvent) => {
              if (!isTabListKey(event.key, event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)) return;
              isInsideListKeyDown = true;
              try {
                listProps.onKeyDown?.(event);
              } finally {
                isInsideListKeyDown = false;
              }
            }}
          />
        )}
        id={props.listId}
        class={props.listClass}
        aria-label={props.listLabel}
      >
        <For each={props.items} keyed={(item: Item) => item.value}>
          {(item: Accessor<Item>) => (
            <KobalteTabs.Trigger
              value={item().value}
              id={item().triggerId}
              aria-controls={item().panelId}
              class={props.triggerClass}
              draggable="true"
              onPointerDown={() => {
                pressedValue = null;
              }}
              onClick={() => {
                const isSelection = isClickSelection(pressedValue, props.activeValue, item().value);
                pressedValue = null;
                isInsideTriggerClick = true;
                queueMicrotask(() => {
                  isInsideTriggerClick = false;
                });
                if (isSelection) props.onClickSelect(item().value);
              }}
              data-drop-target={props.dropTargetValue === item().value ? 'true' : undefined}
              onDragStart={(event: DragEvent) => props.onTriggerDragStart(item().value, event)}
              onDragOver={(event: DragEvent) => props.onTriggerDragOver(item().value, event)}
              onDragLeave={() => props.onTriggerDragLeave()}
              onDrop={(event: DragEvent) => props.onTriggerDrop(item().value, event)}
              onDragEnd={() => props.onTriggerDragEnd()}
            >
              {props.renderTrigger(item)}
            </KobalteTabs.Trigger>
          )}
        </For>
      </KobalteTabs.List>
    </KobalteTabs>
  );
}
