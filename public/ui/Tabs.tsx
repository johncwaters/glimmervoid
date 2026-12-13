import { For, createMemo } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { nextRovingIndex } from '../roving-keys-core.ts';
import { Pressable } from './Pressable.tsx';
import { tabsDescriptor } from './tabs-core.ts';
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
}

export function Tabs<Item extends TabItem>(props: TabsProps<Item>): JSX.Element {
  const descriptor = createMemo(() => tabsDescriptor({ items: props.items, activeValue: props.activeValue }));
  const selectByKey = (fromValue: string, event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const fromIndex = props.items.findIndex((item) => item.value === fromValue);
    const nextIndex = nextRovingIndex(event.key, fromIndex, props.items.length, 'horizontal');
    if (nextIndex === null) return;
    event.preventDefault();
    const nextValue = props.items[nextIndex].value;
    if (nextValue !== props.activeValue) props.onChange(nextValue);
  };
  return (
    <div role="tablist" id={props.listId} class={props.listClass} aria-label={props.listLabel}>
      <For each={props.items} keyed={(item: Item) => item.value}>
        {(item: Accessor<Item>) => (
          <Pressable
            role="tab"
            id={item().triggerId}
            aria-controls={item().panelId}
            aria-selected={descriptor().shownValue === item().value ? 'true' : 'false'}
            tabindex={descriptor().shownValue === item().value ? 0 : -1}
            class={props.triggerClass}
            onClick={() => props.onClickSelect(item().value)}
            onKeyDown={(event: KeyboardEvent) => selectByKey(item().value, event)}
          >
            {props.renderTrigger(item)}
          </Pressable>
        )}
      </For>
    </div>
  );
}
