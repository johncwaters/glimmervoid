import { createEffect, createMemo } from 'solid-js';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';
import type { MachineSlot } from './machine-slot.ts';
import { createPickerSource } from './picker-source.ts';
import type { PickerSource } from './picker-source.ts';

interface PickerMachineControllerOptions {
  machineSlot: MachineSlot;
  onMachineChanged: (isHome: boolean) => void;
  onReady: () => void;
  onAccountsChanged: (source: PickerSource) => void;
  onHandleSourceChanged: (source: PickerSource) => void;
}

export function createPickerMachineController(options: PickerMachineControllerOptions) {
  let activeServer: ServerKey = options.machineSlot.peek().server;
  let activeSource: PickerSource = createPickerSource(activeServer);
  let stopBindings = (): void => {};

  const isHome = createMemo(() => options.machineSlot.read().server === HOME_SERVER);

  const bindSource = (nextSource: PickerSource): void => {
    stopBindings();
    const releaseMachine = nextSource.hold();
    const stopRecovery = nextSource.followRecovery(options.onReady);
    const stopAccounts = nextSource.followAccounts(() => options.onAccountsChanged(nextSource));
    stopBindings = () => {
      stopAccounts();
      stopRecovery();
      releaseMachine();
    };
  };

  createEffect(
    () => ({ server: options.machineSlot.read().server, isReady: options.machineSlot.read().isReady }),
    ({ server, isReady }) => {
      if (server !== activeServer) {
        activeServer = server;
        activeSource = createPickerSource(server);
        bindSource(activeSource);
        options.onHandleSourceChanged(activeSource);
        options.onMachineChanged(activeSource.isHome);
      }
      if (isReady) options.onReady();
    },
  );

  return {
    source: () => activeSource,
    isHome,
    start: () => {
      bindSource(activeSource);
      return () => { stopBindings(); };
    },
  };
}
