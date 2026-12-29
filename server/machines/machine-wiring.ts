import type { IncomingMessage } from 'node:http';

import type { Express } from 'express';

import type { MachineEntry } from '../../shared/contracts/machines.ts';
import type { Session } from '../../session/sessions.ts';
import type { ConfigStore, GlimmervoidConfig } from '../config-store.ts';
import type { RequestTrust } from '../core/request-trust.ts';
import type { WakeWiring } from '../wakes/wake-wiring.ts';
import type { HomeChildren } from '../agent-api/home-children.ts';
import { createChildMachines } from './child-machines.ts';
import { mountChildRoutes } from './child-routes.ts';
import { createAnswerHome } from './linked-home-requests.ts';
import type { LinkedHomeCheck } from './linked-home-requests.ts';
import { createMachineLinkEndpoint } from './link-endpoint.ts';
import { createMachineAlerts } from './machine-alerts.ts';
import type { AlertLifecycle } from './machine-alerts.ts';
import { createMachineBroadcast } from './machine-broadcast.ts';
import type { MachineFrame } from './machine-broadcast.ts';
import { createMachineFrames } from './machine-frames.ts';
import type { MachineFrames } from './machine-frames.ts';
import { createMachineRegistry } from './machine-registry.ts';
import type { MachineRegistry } from './machine-registry.ts';
import { mountLinkedMachineRoutes } from './machine-routes.ts';
import type { RefuseNonLocalCaller } from './machine-routes.ts';
import { createRepositoryKeys } from './repository-keys.ts';
import { createSessionAlerts } from './session-alerts.ts';
import { mountSessionReplyRoute } from './session-reply-route.ts';

interface MachineWiringOptions {
  configStore: ConfigStore;
  build: string;
  remoteListenerPort: () => number | null;
  remoteAuth: { isDeviceTrusted: (deviceId: string) => boolean; isOwner: (request: IncomingMessage) => boolean; trustOf: (request: IncomingMessage) => RequestTrust; authenticate: (request: IncomingMessage) => { device: { id: string } | null } };
  listSessions: () => Session[];
  homeChildren: () => HomeChildren | null;
  pendingWakesBySession: () => ReturnType<WakeWiring['pendingWakesBySession']>;
  broadcast: (frame: MachineFrame) => void;
  notifications: () => AlertLifecycle;
}

function mountLinkedHomeRoutes(app: Express, { homeChildren, listSessions, ...linkedHomeCheck }: Pick<MachineWiringOptions, 'homeChildren' | 'listSessions'> & LinkedHomeCheck): void {
  const answerHome = createAnswerHome(linkedHomeCheck);
  mountChildRoutes(app, { homeChildren, answerHome });
  mountSessionReplyRoute(app, { listSessions, answerHome });
}

function createMachineRequests(registry: MachineRegistry, frames: MachineFrames) {
  return {
    framePathFor: (asker: Parameters<MachineFrames['pathFor']>[0], machineId: string): ReturnType<MachineFrames['pathFor']> => {
      registry.noteUse(machineId);
      return frames.pathFor(asker, machineId);
    },
    wakeMachine: async (machineId: string): Promise<{ ok: boolean; error?: string }> => {
      const problem = await registry.ensureUp(machineId);
      if (problem !== null) return { ok: false, error: problem };
      const isConnected = registry.list().some(({ entry, state }) => entry.id === machineId && state === 'connected');
      return isConnected ? { ok: true } : { ok: false, error: 'it is away and has no wake command that can help' };
    },
  };
}

function homeProjectPaths(configStore: ConfigStore, listSessions: () => Session[]): string[] {
  return [
    ...configStore.config.projects.flatMap((project) => (project.repos === undefined && project.path ? [project.path] : [])),
    ...listSessions().flatMap((session) => (session.workspaceRepos === null && session.path ? [session.path] : [])),
  ];
}

function noteHomeSessionMessage(
  message: { type?: unknown; id?: unknown },
  noteSessionChanged: (sessionId: string) => void,
  noteHomeProjectsChanged: () => void,
): void {
  if (String(message.type).startsWith('session-') && typeof message.id === 'string') noteSessionChanged(message.id);
  if (message.type === 'session-added' || message.type === 'session-removed') noteHomeProjectsChanged();
}

function createMachineWiring({ configStore, build, remoteListenerPort, remoteAuth, listSessions, homeChildren, pendingWakesBySession, broadcast, notifications }: MachineWiringOptions) {
  const registry = createMachineRegistry({ configStore, ownBuild: build, hasOpenView: (machineId) => frames.hasOpenForward(machineId) });
  const repositoryKeys = createRepositoryKeys((projectPath) => {
    for (const session of listSessions()) if (session.path === projectPath) endpoint.noteSessionChanged(session.id);
  });
  const readHomeRepositories = () => repositoryKeys.repositoriesOf(homeProjectPaths(configStore, listSessions));
  const sessionAlerts = createSessionAlerts({
    isListedSession: (sessionId) => listSessions().some(({ id }) => id === sessionId),
    onChanged: (sessionId) => endpoint.noteSessionChanged(sessionId),
  });
  const alerts = createMachineAlerts({ notifications, isHomeSession: (sessionId) => listSessions().some(({ id }) => id === sessionId) });
  const machineBroadcast = createMachineBroadcast({ registry, readHomeRepositories, broadcast, alerts });
  const frames = createMachineFrames({ registry, ...remoteAuth });
  const isRemoteRequest = (request: IncomingMessage): boolean => request.socket.localPort === remoteListenerPort();
  const endpoint = createMachineLinkEndpoint({
    listSessions,
    lastWorkedAtOf: (sessionId) => {
      const lastWorkedAt = configStore.config.projects.find((project) => project.id === sessionId)?.lastWorkedAt;
      return typeof lastWorkedAt === 'number' ? lastWorkedAt : null;
    },
    repositoryKeyOf: repositoryKeys.keyOf,
    alertOf: sessionAlerts.alertOf,
    savedConfigSettled: () => configStore.idle(),
    nextSessionWakeAt: () => {
      const fireTimes = pendingWakesBySession().flatMap(({ wakes }) => wakes.filter((wake) => wake.kind !== 'source').map((wake) => wake.nextFireAt));
      return fireTimes.length === 0 ? null : Math.min(...fireTimes);
    },
    build,
    isRemoteRequest,
    isDeviceTrusted: remoteAuth.isDeviceTrusted,
    childNews: { startReplay: (home) => homeChildren()?.startReplay(home) ?? null },
  });

  return {
    childMachines: createChildMachines(registry),
    sendToHome: endpoint.sendToHome,
    mountRoutes: (app: Express, refusalOfCaller: RefuseNonLocalCaller): void => {
      endpoint.mountRoutes(app);
      mountLinkedHomeRoutes(app, { homeChildren, listSessions, isRemoteRequest, deviceIdOf: (request) => remoteAuth.authenticate(request).device?.id ?? null });
      mountLinkedMachineRoutes(app, registry, refusalOfCaller);
    },
    entryOf: (machineId: string): MachineEntry | null => registry.list().find(({ entry }) => entry.id === machineId)?.entry ?? null,
    snapshotMessage: machineBroadcast.snapshotMessage,
    noteNotificationChange: sessionAlerts.noteNotificationChange,
    hasActiveAgents: alerts.hasActiveAgents,
    frames,
    ...createMachineRequests(registry, frames),
    acceptFeed: endpoint.acceptFeed,
    closeUntrusted: (): void => {
      endpoint.closeUntrustedFeeds();
      frames.closeRefused();
    },
    noteSessionMessage: (message: { type?: unknown; id?: unknown }): void => noteHomeSessionMessage(message, endpoint.noteSessionChanged, machineBroadcast.noteHomeProjectsChanged),
    applyConfig: (config: GlimmervoidConfig): void => {
      registry.applyConfig(config);
      machineBroadcast.noteHomeProjectsChanged();
    },
    stop: (): void => {
      registry.stop();
      machineBroadcast.stop();
      endpoint.stop();
    },
  };
}

type MachineWiring = ReturnType<typeof createMachineWiring>;

export { createMachineWiring };
export type { MachineWiring };
