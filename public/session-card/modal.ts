import { focusFirstWithin, isModalOpen, keepFocusInside, openModals, returnLostFocusTo, syncModalInert } from '../ui/modal-state.ts';
import { mountConfirmDialog, mountModalOverlay } from './DialogOverlay.tsx';

export { isModalOpen };

function isTopmostOverlay(overlay: HTMLElement) {
  return openModals.at(-1)?.overlay === overlay;
}

function canReturnFocusTo(opener: Element | null): opener is HTMLElement {
  return opener instanceof HTMLElement && opener.isConnected && !opener.closest('[inert]');
}

function returnFocusAfterClose(opener: Element | null) {
  if (canReturnFocusTo(opener)) {
    opener.focus();
    return;
  }
  const topmostDialog = openModals.at(-1)?.dialog;
  if (topmostDialog) focusFirstWithin(topmostDialog);
}

export function createModalOverlay({ dialogClass = 'dialog', closeOnBackdrop = true, onEscape }: {
  dialogClass?: string;
  closeOnBackdrop?: boolean;
  onEscape?: () => void;
} = {}) {
  for (const entry of [...openModals]) {
    if (entry.dialog instanceof HTMLDialogElement && entry.dialog.open) entry.dialog.close();
  }
  const opener = document.activeElement;

  let close = () => {};
  const { overlay, dialog, dispose } = mountModalOverlay({
    dialogClass,
    closeOnBackdrop,
    onBackdropClose: () => close(),
  });
  const modal = { overlay, dialog };
  openModals.push(modal);
  syncModalInert();

  function onKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (!isTopmostOverlay(overlay)) return;
    e.preventDefault();
    if (onEscape) {
      onEscape();
      return;
    }
    close();
  }
  document.addEventListener('keydown', onKeydown);

  requestAnimationFrame(() => keepFocusInside(dialog));
  const stopReturningLostFocus = returnLostFocusTo(dialog);

  close = () => {
    const modalIndex = openModals.indexOf(modal);
    if (modalIndex < 0) return;
    openModals.splice(modalIndex, 1);
    stopReturningLostFocus();
    dispose();
    document.removeEventListener('keydown', onKeydown);
    syncModalInert();
    returnFocusAfterClose(opener);
  };

  return { overlay, dialog, close };
}

export function applyDialogAria(dialog: HTMLElement, titleId: string) {
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', titleId);
}

export function openConfirmDialog(options: {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm?: () => void;
}) {
  mountConfirmDialog(options);
}
