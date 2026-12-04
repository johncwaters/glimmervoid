export interface TabItem {
  readonly value: string;
  readonly triggerId: string;
  readonly panelId: string;
}

interface TabsDescriptorInput {
  readonly items: readonly TabItem[];
  readonly activeValue: string;
}

export function tabsDescriptor(input: TabsDescriptorInput): { readonly shownValue: string | undefined } {
  const isActiveShown = input.items.some((item) => item.value === input.activeValue);
  return { shownValue: isActiveShown ? input.activeValue : input.items[0]?.value };
}
