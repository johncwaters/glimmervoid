import { setInterfaceSoundsEnabled, setNotificationsEnabled, setSoundEnabled } from '../ui-prefs.ts';

export function isEmbedded(): boolean {
  return globalThis.origin === 'null' && globalThis.parent !== globalThis.window;
}

export function silenceEmbeddedPage(): void {
  if (!isEmbedded()) return;
  setSoundEnabled(false);
  setInterfaceSoundsEnabled(false);
  setNotificationsEnabled(false);
}
