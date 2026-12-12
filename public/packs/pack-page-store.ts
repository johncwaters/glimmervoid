import { createSyncedSignal } from '../ui/store-signal.ts';

export type PackPageTarget = { packName: string; slug: string | null };

const openPage = createSyncedSignal<PackPageTarget | null>(null);
const pageListeners = new Set<() => void>();

function changeOpenPage(target: PackPageTarget | null): void {
  openPage.update(target);
  for (const listener of [...pageListeners]) listener();
}

export const openPackPageTarget = openPage.read;

export function openPackPage(target: PackPageTarget): void {
  changeOpenPage(target);
}

export function closePackPage(): void {
  if (openPage.peek() === null) return;
  changeOpenPage(null);
}

export function isPackPageOpen(): boolean {
  return openPage.peek() !== null;
}

export function onPackPageChanged(listener: () => void): void {
  pageListeners.add(listener);
}
