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

function focusableWithin(container: HTMLElement): HTMLElement[] {
  const reachable = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
    .filter((candidate) => candidate.tabIndex >= 0
      && !candidate.matches(':disabled')
      && !candidate.closest('[inert]')
      && candidate.getClientRects().length > 0);
  return reachable.filter((candidate) => isRadioGroupTabStop(candidate, reachable));
}

function hasUsableFocusInside(dialog: HTMLElement): boolean {
  const active = document.activeElement;
  return active !== null && dialog.contains(active) && !active.matches(':disabled');
}

function isFocusOnPage(): boolean {
  return document.activeElement === null || document.activeElement === document.body;
}

function focusedDisabledControlIn(dialog: HTMLElement): Element | null {
  const active = document.activeElement;
  return active && dialog.contains(active) && active.matches(':disabled') ? active : null;
}

function isStillDisabledIn(dialog: HTMLElement, control: Element): boolean {
  return dialog.contains(control) && control.matches(':disabled');
}

function holdFocusOn(dialog: HTMLElement): void {
  if (!dialog.hasAttribute('tabindex')) dialog.tabIndex = -1;
  dialog.focus();
}

export function focusFirstWithin(container: HTMLElement): void {
  const firstFocusable = focusableWithin(container)[0];
  if (firstFocusable) {
    firstFocusable.focus();
    return;
  }
  container.focus();
}

export function keepFocusInside(dialog: HTMLElement): void {
  if (!dialog.isConnected || openModals.at(-1)?.dialog !== dialog) return;
  if (hasUsableFocusInside(dialog)) return;
  focusFirstWithin(dialog);
}

export function returnLostFocusTo(dialog: HTMLElement): () => void {
  let controlAwaitingFocus: Element | null = null;
  const focusLossWatcher = new MutationObserver(() => {
    if (openModals.at(-1)?.dialog !== dialog) return;
    const focusedDisabledControl = focusedDisabledControlIn(dialog);
    if (focusedDisabledControl) {
      controlAwaitingFocus = focusedDisabledControl;
      holdFocusOn(dialog);
      return;
    }
    if (controlAwaitingFocus && isStillDisabledIn(dialog, controlAwaitingFocus)) return;
    const isFocusHeldOnDialog = controlAwaitingFocus !== null && document.activeElement === dialog;
    controlAwaitingFocus = null;
    if (isFocusHeldOnDialog) {
      focusFirstWithin(dialog);
      return;
    }
    if (isFocusOnPage()) keepFocusInside(dialog);
  });
  focusLossWatcher.observe(dialog, { childList: true, subtree: true, attributeFilter: ['disabled'] });
  return () => focusLossWatcher.disconnect();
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
  const isFocusInside = document.activeElement !== container && container.contains(document.activeElement);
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

export function focusedMenuItemIndex(items: readonly HTMLElement[]): number {
  const focusedElement = document.activeElement;
  return focusedElement instanceof HTMLElement ? items.indexOf(focusedElement) : -1;
}

let pagePointerHoldCount = 0;
let pagePointerEventsBeforeHold = '';

export function holdPagePointerEvents(): () => void {
  if (pagePointerHoldCount === 0) {
    pagePointerEventsBeforeHold = document.body.style.pointerEvents;
    document.body.style.pointerEvents = 'none';
  }
  pagePointerHoldCount += 1;
  let isReleased = false;
  return () => {
    if (isReleased) return;
    isReleased = true;
    pagePointerHoldCount -= 1;
    if (pagePointerHoldCount === 0) document.body.style.pointerEvents = pagePointerEventsBeforeHold;
  };
}

export function shownMenuItems(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')].filter((item) => {
    if (item instanceof HTMLButtonElement && item.disabled) return false;
    if (item.getAttribute('aria-disabled') === 'true') return false;
    return item.checkVisibility();
  });
}
