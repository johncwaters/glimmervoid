export interface OptionSection<Option> {
  readonly key: string;
  readonly label: string | null;
  readonly options: readonly Option[];
}

export interface OptionEntry<Option> {
  readonly key: string;
  readonly text: string;
  readonly option: Option;
}

export interface EntrySection<Option> {
  readonly key: string;
  readonly label: string | null;
  readonly entries: readonly OptionEntry<Option>[];
}

type ComboboxOptions<Option> = {
  readonly sections: readonly OptionSection<Option>[];
  readonly optionKey: (option: Option) => string;
  readonly optionText: (option: Option) => string;
  readonly picked: Option | null;
  readonly pickedMany?: readonly Option[];
};

type ComboboxDescriptor<Option> = {
  readonly entrySections: EntrySection<Option>[];
  readonly pickedEntry: OptionEntry<Option> | null;
  readonly pickedKeys: ReadonlySet<string>;
};

const SELECTOR_BREAKING_CHARACTERS = /[%"\\\n\r\f]/g;

export function selectorSafeKeyOf(key: string): string {
  return key.replace(SELECTOR_BREAKING_CHARACTERS, (character) => encodeURIComponent(character));
}

export function entryOf<Option>(option: Option, optionKey: (option: Option) => string, optionText: (option: Option) => string): OptionEntry<Option> {
  return { key: selectorSafeKeyOf(optionKey(option)), text: optionText(option), option };
}

export function comboboxDescriptor<Option>(options: ComboboxOptions<Option>): ComboboxDescriptor<Option> {
  return {
    entrySections: options.sections.map((section) => ({
      key: section.key,
      label: section.label,
      entries: section.options.map((option) => entryOf(option, options.optionKey, options.optionText)),
    })),
    pickedEntry: options.picked === null ? null : entryOf(options.picked, options.optionKey, options.optionText),
    pickedKeys: new Set([...(options.picked === null ? [] : [options.picked]), ...(options.pickedMany ?? [])].map((option) => selectorSafeKeyOf(options.optionKey(option)))),
  };
}

export function createCarriedClickGuard(): { onMouseDown: (event: { detail: number }) => void; release: () => void; isClickCarriedOver: () => boolean } {
  let hasPressStartedInList = false;
  let isCarriedOver = false;
  return {
    onMouseDown(event) {
      isCarriedOver = event.detail > 1 && !hasPressStartedInList;
      hasPressStartedInList = !isCarriedOver;
    },
    release() {
      isCarriedOver = false;
    },
    isClickCarriedOver: () => isCarriedOver,
  };
}

export function isSameEntry<Option>(left: OptionEntry<Option> | null, right: OptionEntry<Option> | null): boolean {
  return left?.key === right?.key;
}
