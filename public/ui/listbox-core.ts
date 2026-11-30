import { entryOf, selectorSafeKeyOf } from './combobox-core.ts';
import type { OptionEntry } from './combobox-core.ts';

type ListboxOptions<Option> = {
  readonly options: readonly Option[];
  readonly optionKey: (option: Option) => string;
  readonly optionText: (option: Option) => string;
  readonly pickedKeys: readonly string[];
};

type ListboxDescriptor<Option> = {
  readonly entries: OptionEntry<Option>[];
  readonly pickedEntryKeys: readonly string[];
};

export function listboxDescriptor<Option>(options: ListboxOptions<Option>): ListboxDescriptor<Option> {
  return {
    entries: options.options.map((option) => entryOf(option, options.optionKey, options.optionText)),
    pickedEntryKeys: options.pickedKeys.map(selectorSafeKeyOf),
  };
}

export function unchangedEntriesOr<Option>(previousEntries: OptionEntry<Option>[] | undefined, nextEntries: OptionEntry<Option>[]): OptionEntry<Option>[] {
  if (previousEntries === undefined) return nextEntries;
  return JSON.stringify(previousEntries) === JSON.stringify(nextEntries) ? previousEntries : nextEntries;
}

export function pickedEntryOf<Option>(entries: readonly OptionEntry<Option>[], pickedKeys: Iterable<string>): OptionEntry<Option> | undefined {
  const pickedKey = [...pickedKeys][0];
  return entries.find((entry) => entry.key === pickedKey);
}
