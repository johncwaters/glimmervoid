import type { Express } from 'express';

import type { Session } from '../../session/sessions.ts';
import type { ConfigStore, GlimmervoidConfig } from '../config-store.ts';
import type { WakeWiring } from '../wakes/wake-wiring.ts';
import { createMachineLinkEndpoint } from './link-endpoint.ts';
import { createMachineRegistry } from './machine-registry.ts';
import { mountLinkedMachineRoutes } from './machine-routes.ts';
import type { RefuseNonLocalCaller } from './machine-routes.ts';

interface MachineWiringOptions {
  configStore: ConfigStore;
  build: string;
  remoteListenerPort: () => number | null;
  isDeviceTrusted: (deviceId: string) => boolean;
  listSessions: () => Session[];
  pendingWakesBySession: () => ReturnType<WakeWiring['pendingWakesBySession']>;
}

function createMachineWiring({ configStore, build, remoteListenerPort, isDeviceTrusted, listSessions, pendingWakesBySession }: MachineWiringOptions) {
  const registry = createMachineRegistry({ configStore, ownBuild: build });
  const endpoint = createMachineLinkEndpoint({
    listSessions,
    lastWorkedAtOf: (sessionId) => {
      const lastWorkedAt = configStore.config.projects.find((project) => project.id === sessionId)?.lastWorkedAt;
      return typeof lastWorkedAt === 'number' ? lastWorkedAt : null;
    },
    savedConfigSettled: () => configStore.idle(),
    nextSessionWakeAt: () => {
      const fireTimes = pendingWakesBySession().flatMap(({ wakes }) => wakes.map((wake) => wake.nextFireAt));
      return fireTimes.length === 0 ? null : Math.min(...fireTimes);
    },
    build,
    isRemoteRequest: (request) => request.socket.localPort === remoteListenerPort(),
    isDeviceTrusted,
  });

  return {
    mountRoutes: (app: Express, refusalOfCaller: RefuseNonLocalCaller): void => {
      endpoint.mountRoutes(app);
      mountLinkedMachineRoutes(app, registry, refusalOfCaller);
    },
    acceptFeed: endpoint.acceptFeed,
    closeUntrustedFeeds: endpoint.closeUntrustedFeeds,
    noteSessionMessage: (message: { type?: unknown; id?: unknown }): void => {
      if (String(message.type).startsWith('session-') && typeof message.id === 'string') endpoint.noteSessionChanged(message.id);
    },
    applyConfig: (config: GlimmervoidConfig): void => registry.applyConfig(config),
    stop: (): void => {
      registry.stop();
      endpoint.stop();
    },
  };
}

export { createMachineWiring };
