import type { MachineView } from '../../shared/contracts/machines.ts';
import { askMachineAboutChild } from './machine-client.ts';
import type { ChildAnswer } from './machine-client.ts';
import type { MachineRegistry } from './machine-registry.ts';

interface ChildMachines {
  readonly events: MachineRegistry['events'];
  views(): MachineView[];
  ask(machineId: string, route: string, body: object, timeoutMs: number): Promise<ChildAnswer>;
}

function createChildMachines(registry: MachineRegistry): ChildMachines {
  return {
    events: registry.events,
    views: () => registry.list(),
    ask: async (machineId, route, body, timeoutMs) => {
      const access = registry.frameAccess(machineId);
      if (access === null) return { kind: 'unanswered' };
      return askMachineAboutChild({ machineUrl: access.origin, deviceCookie: access.deviceCookie, route, body, timeoutMs });
    },
  };
}

export { createChildMachines };
export type { ChildAnswer, ChildMachines };
