interface OpenModal {
  overlay: HTMLElement;
  dialog: HTMLElement;
}

const INERT_BY_MODAL = 'modalInert';

export const openModals: OpenModal[] = [];

export function isModalOpen(): boolean {
  return openModals.length > 0;
}

export function syncModalInert(): void {
  const topmost = openModals.at(-1) ?? null;
  const legacyOverlay = topmost && !(topmost.dialog instanceof HTMLDialogElement) ? topmost.overlay : null;
  for (const child of document.body.children) {
    if (!(child instanceof HTMLElement)) continue;
    if (legacyOverlay && child !== legacyOverlay && !child.contains(legacyOverlay)) {
      if (child.inert) continue;
      child.inert = true;
      child.dataset[INERT_BY_MODAL] = 'true';
      continue;
    }
    if (child.dataset[INERT_BY_MODAL] !== 'true') continue;
    child.inert = false;
    delete child.dataset[INERT_BY_MODAL];
  }
}

const FOCUSABLE_SELECTOR = 'a[href], button, input, select, textarea, [tabindex]';

function isRadioGroupTabStop(candidate: HTMLElement, reachable: readonly HTMLElement[]): boolean {
  if (!(candidate instanceof HTMLInputElement) || candidate.type !== 'radio' || !candidate.name) return true;
  const group = reachable.filter((other) => other instanceof HTMLInputElement && other.type === 'radio' && other.name === candidate.name && other.form === candidate.form);
  const checkedRadio = group.find((radio) => radio instanceof HTMLInputElement && radio.checked);
  return candidate === (checkedRadio ?? group[0]);
}

export function focusableWithin(container: HTMLElement): HTMLElement[] {
  const reachable = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
    .filter((candidate) => candidate.tabIndex >= 0
      && !candidate.matches(':disabled')
      && !candidate.closest('[inert]')
      && candidate.getClientRects().length > 0);
  return reachable.filter((candidate) => isRadioGroupTabStop(candidate, reachable));
}

export function trapTabWithin(container: HTMLElement, event: KeyboardEvent): void {
  if (event.key !== 'Tab') return;
  const focusable = focusableWithin(container);
  if (focusable.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const isFocusInside = container.contains(document.activeElement);
  if (event.shiftKey && (document.activeElement === first || !isFocusInside)) {
    event.preventDefault();
    last.focus();
    return;
  }
  if (!event.shiftKey && (document.activeElement === last || !isFocusInside)) {
    event.preventDefault();
    first.focus();
  }
}
