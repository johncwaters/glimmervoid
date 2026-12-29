import type { decideFocusTarget } from './add-session-picker-core.ts';
import type { machineFocusTargetOf } from './machine-slot-core.ts';

type PickerFocusTarget = ReturnType<typeof decideFocusTarget> | NonNullable<ReturnType<typeof machineFocusTargetOf>>;

export interface PickerFocusables {
  findInput?: HTMLInputElement;
  list?: HTMLElement;
  machineList?: HTMLElement;
  signInPanel?: HTMLElement;
  workspaceFindInput?: HTMLInputElement;
  pathInput?: HTMLInputElement;
  confirmButton?: HTMLButtonElement;
}

interface PickerSurroundings {
  dialog: HTMLElement;
  words: ReadonlySet<HTMLButtonElement>;
  isMachineListOpen: boolean;
}

function focusPickedRow(list: HTMLElement | undefined): void {
  const picked = list?.querySelector<HTMLElement>('.add-session-row[aria-selected="true"]');
  (picked ?? list?.querySelector<HTMLElement>('.add-session-row:not(:disabled)'))?.focus();
}

function focusSignIn(panel: HTMLElement | undefined): void {
  (panel?.querySelector<HTMLElement>('[data-action="start-add-session-sign-in"]') ?? panel)?.focus();
}

export function focusPickerTarget(target: PickerFocusTarget, focusables: PickerFocusables, { dialog, words, isMachineListOpen }: PickerSurroundings): void {
  const focusByTarget: Record<PickerFocusTarget, () => void> = {
    none: () => {},
    dialog: () => dialog.focus(),
    'machine-word': () => [...words].find((word) => word.dataset.slot === 'machine' && word.isConnected)?.focus(),
    find: () => focusables.findInput?.focus(),
    'selected-row': () => focusPickedRow(isMachineListOpen ? focusables.machineList : focusables.list),
    'sign-in': () => focusSignIn(focusables.signInPanel),
    'workspace-find': () => focusables.workspaceFindInput?.focus(),
    path: () => focusables.pathInput?.focus(),
    confirm: () => focusables.confirmButton?.focus(),
  };
  focusByTarget[target]();
}

export function isPickerFocusAdrift(dialog: HTMLElement, words: ReadonlySet<HTMLButtonElement>): boolean {
  const focused = document.activeElement;
  if (focused === null || focused === document.body || focused === dialog) return true;
  return (focused instanceof HTMLButtonElement && words.has(focused)) || focused.closest('[hidden]') !== null;
}
