import { createEffect, onSettled, untrack } from 'solid-js';
import { setDraftDirty } from './settings-panel-state.ts';

export function syncFieldOnRefresh(settingId: string, version: () => number, resetGeneration: () => number, sync: (isReset: boolean) => void): void {
  onSettled(() => () => setDraftDirty(settingId, false));
  let lastResetGeneration = untrack(resetGeneration);
  createEffect(
    () => ({ version: version(), reset: resetGeneration() }),
    ({ reset }) => {
      const isReset = reset !== lastResetGeneration;
      lastResetGeneration = reset;
      sync(isReset);
    },
  );
}

export function reassertOnRefresh<Value>(read: () => { version: number; value: Value }, apply: (value: Value) => void): void {
  createEffect(read, ({ value }) => apply(value));
}
