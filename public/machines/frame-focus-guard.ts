export function returnTakenFocus({ target }: FocusEvent): void {
  setTimeout(() => {
    const focused = document.activeElement;
    if (!(focused instanceof HTMLIFrameElement) || !focused.matches('.remote-view-frame[inert]')) return;
    focused.blur();
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }, 0);
}
