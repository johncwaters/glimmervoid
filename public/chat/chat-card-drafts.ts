export interface CardDraft {
  readonly cardId: string;
  readonly values: readonly string[];
  readonly focusedIndex: number;
}

const CARD_CONTROL_SELECTOR = 'input, textarea, select, button, [data-card-keys]';
const CHECKED_VALUE = 'checked';

function controlsOf(root: ParentNode, cardId: string): HTMLElement[] {
  const cardElement = root.querySelector(`[data-part-id="${CSS.escape(cardId)}"]`);
  return [...(cardElement?.querySelectorAll<HTMLElement>(CARD_CONTROL_SELECTOR) ?? [])];
}

function isPickRow(control: HTMLElement): boolean {
  return control.getAttribute('role') === 'checkbox';
}

function controlValueOf(control: HTMLElement): string {
  if (isPickRow(control)) return control.getAttribute('aria-checked') === 'true' ? CHECKED_VALUE : '';
  if (control instanceof HTMLInputElement && control.type === 'checkbox') return control.checked ? CHECKED_VALUE : '';
  if (control instanceof HTMLSelectElement) return control.selectedIndex > 0 ? control.value : '';
  if (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) return control.value;
  return '';
}

function fillControl(control: HTMLElement, value: string): void {
  const isToggle = isPickRow(control) || (control instanceof HTMLInputElement && control.type === 'checkbox');
  if (isToggle) {
    control.click();
    return;
  }
  if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control instanceof HTMLSelectElement)) return;
  control.value = value;
  control.dispatchEvent(new Event('input', { bubbles: true }));
}

export function readCardDraft(root: ParentNode, cardId: string): CardDraft {
  const controls = controlsOf(root, cardId);
  return { cardId, values: controls.map(controlValueOf), focusedIndex: controls.findIndex((control) => control === document.activeElement) };
}

export function restoreCardDraft(root: ParentNode, draft: CardDraft): void {
  const controls = controlsOf(root, draft.cardId);
  if (controls.length !== draft.values.length) return;
  for (const [index, control] of controls.entries()) {
    const value = draft.values[index] ?? '';
    if (value !== '' && controlValueOf(control) === '') fillControl(control, value);
  }
  if (document.activeElement !== document.body) return;
  controls[draft.focusedIndex]?.focus({ preventScroll: true });
}
