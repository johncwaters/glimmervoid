export interface TabItem {
  readonly value: string;
  readonly triggerId: string;
  readonly panelId: string;
}

const TAB_LIST_KEYS: ReadonlySet<string> = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

export function isTabListKey(key: string, hasModifier: boolean): boolean {
  return !hasModifier && TAB_LIST_KEYS.has(key);
}

interface TabsDescriptorInput {
  readonly items: readonly TabItem[];
  readonly activeValue: string;
}

export function tabsDescriptor(input: TabsDescriptorInput): { readonly shownValue: string | undefined } {
  const isActiveShown = input.items.some((item) => item.value === input.activeValue);
  return { shownValue: isActiveShown ? input.activeValue : input.items[0]?.value };
}

type TabChangeSource = 'key' | 'click' | 'press';

export function tabChangeSource(isInsideListKeyDown: boolean, isInsideTriggerClick: boolean): TabChangeSource {
  if (isInsideListKeyDown) return 'key';
  if (isInsideTriggerClick) return 'click';
  return 'press';
}

export function isClickSelection(pressedValue: string | null, activeValue: string, clickedValue: string): boolean {
  return pressedValue === clickedValue || activeValue === clickedValue;
}
