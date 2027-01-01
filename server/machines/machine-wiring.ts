import fsp from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';

import type { Express } from 'express';

import { cachedAgentResolvability, getAdapter, listAgentIds } from '../../session/adapters/index.ts';
import type { MachineEntry, MachineInfo } from '../../shared/contracts/machines.ts';
import { EGRESS_GRANT_AGENT_IDS, MACHINE_NAME_MAX_CHARS, MACHINE_LINK_MIN_PROTOCOL_VERSION, MACHINE_LINK_PROTOCOL_VERSION } from '../../shared/contracts/machines.ts';
import type { LinkedHomeKind } from '../../shared/contracts/spawned-children.ts';
import { errorMessage } from '../../shared/text.ts';
import type { Session } from '../../session/sessions.ts';
import type { ConfigStore, GlimmervoidConfig } from '../config-store.ts';
import type { RequestTrust } from '../core/request-trust.ts';
import type { MachineUpgradeRoute } from '../core/upgrade-route.ts';
import { readMemoryHeadroom } from '../memory-probe.ts';
import { isKeyringLoginAgent, modelLoginFileFor } from '../sandbox/core/credential-decider-core.ts';
import { ANTIGRAVITY_TOKEN_FILE_SEGMENTS } from '../sandbox/core/keyring-login-core.ts';
import type { SharedEgressAuthority } from '../sandbox/remote-egress-bridge.ts';
import type { RemoteEgressGateway } from '../sandbox/remote-egress-gateway.ts';
import type { ModelLoginAccess } from '../sandbox/sandbox-wiring.ts';
import type { WakeWiring } from '../wakes/wake-wiring.ts';
import type { HomeVault } from '../secrets/home-vault.ts';
import type { HomeChildren } from '../agent-api/home-children.ts';
import { createChildMachines } from './child-machines.ts';
import { mountChildRoutes } from './child-routes.ts';
import { listingOf } from './core/session-summary-core.ts';
import type { HandLinkPhase } from './core/hand-link-core.ts';
import { createHandClient, readSavedHandDeviceIds } from './hand-client.ts';
import type { HandClient } from './hand-client.ts';
import { createAnswerHome } from './linked-home-requests.ts';
import type { LinkedHomeCheck } from './linked-home-requests.ts';
import { mountLinkBackRoute } from './link-back.ts';
import type { LinkBackGrants } from './link-back.ts';
import { createMachineLinkEndpoint } from './link-endpoint.ts';
import { createMachineAlerts } from './machine-alerts.ts';
import type { AlertLifecycle } from './machine-alerts.ts';
import { createMachineBroadcast } from './machine-broadcast.ts';
import type { MachineFrame } from './machine-broadcast.ts';
import { createMachineCredentials } from './machine-credentials.ts';
import { createMachineFrames } from './machine-frames.ts';
import type { MachineFrames } from './machine-frames.ts';
import { createMachineRegistry } from './machine-registry.ts';
import type { MachineRegistry } from './machine-registry.ts';
import { mountLinkedMachineRoutes } from './machine-routes.ts';
import type { RefuseNonLocalCaller } from './machine-routes.ts';
import { createMachineUpdateSync } from './machine-update-sync.ts';
import { createRepositoryKeys } from './repository-keys.ts';
import { createSessionAlerts } from './session-alerts.ts';
import { mountSessionReplyRoute } from './session-reply-route.ts';
import { createSharedVault } from './shared-vault.ts';
import { mountMachineUpdateRoutes } from './update-routes.ts';
import type { MachineUpdatePort } from './update-routes.ts';
import { mountVaultRoutes } from './vault-routes.ts';

interface MachineWiringOptions {
  configStore: ConfigStore;
  build: string;
  version?: string;
  remoteListenerPort: () => number | null;
  remoteAuth: { isDeviceTrusted: (deviceId: string) => boolean; isOwner: (request: IncomingMessage) => boolean; trustOf: (request: IncomingMessage) => RequestTrust; linkBackGrants?: Omit<LinkBackGrants, 'ownName'>; authenticate: (request: IncomingMessage) => { device: { id: string } | null } };
  listSessions: () => Session[];
  homeChildren: () => HomeChildren | null;
  pendingWakesBySession: () => ReturnType<WakeWiring['pendingWakesBySession']>;
  broadcast: (frame: MachineFrame) => void;
  notifications: () => AlertLifecycle;
  update?: () => MachineUpdatePort;
  remoteEgress?: RemoteEgressGateway | null;
  sharedEgressAuthority?: SharedEgressAuthority | null;
  modelLogins?: Pick<ModelLoginAccess, 'readKeyringLogin'> | null;
}

function mountLinkedHomeRoutes(
  app: Express,
  { acceptLinkBack, homeChildren, homeVault, listSessions, update, version, ...linkedHomeCheck }: Pick<MachineWiringOptions, 'homeChildren' | 'listSessions' | 'update' | 'version'> & Pick<MachineRegistry, 'acceptLinkBack'> & LinkedHomeCheck & { homeVault: () => HomeVault | null },
): { stop(): void } {
  const answerHome = createAnswerHome(linkedHomeCheck);
  mountChildRoutes(app, { homeChildren, answerHome, linkedHomeCheck });
  mountLinkBackRoute(app, { acceptLinkBack, answerHome });
  mountVaultRoutes(app, { homeVault, answerHome });
  mountSessionReplyRoute(app, { listSessions, answerHome });
  if (update === undefined) return { stop: () => {} };
  return mountMachineUpdateRoutes(app, { answerHome, update, currentVersion: version, ...linkedHomeCheck });
}

function createOptionalUpdateSync({
  configStore, build, version, registry, update, onNoticeChanged,
}: {
  configStore: ConfigStore;
  build: string;
  version: string | undefined;
  registry: MachineRegistry;
  update: (() => MachineUpdatePort) | undefined;
  onNoticeChanged: (machineId: string) => void;
}) {
  if (update === undefined) return null;
  const machineCredentials = createMachineCredentials({ configPath: configStore.configPath });
  return createMachineUpdateSync({
    registry, isLinkBack: registry.isLinkBack, ownBuild: build, ownVersion: version, update, onNoticeChanged,
    readDeviceCookie: async (machineId) => {
      const access = registry.frameAccess(machineId);
      if (access !== null) return access.deviceCookie;
      const stored = await machineCredentials.read(machineId);
      return stored.ok ? stored.deviceCookie : null;
    },
  });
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

const BYTES_PER_MB = 1024 * 1024;
const KEYRING_PROBE_TIMEOUT_MS = 1_500;

interface DialHomeOptions {
  name: string;
  homeUrl: string;
  pairingLink?: string | null;
  isEphemeral?: boolean;
  onStateChange?: (phase: HandLinkPhase, detail?: string) => void;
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

function lastWorkedAtIn(configStore: ConfigStore, sessionId: string): number | null {
  const lastWorkedAt = configStore.config.projects.find((project) => project.id === sessionId)?.lastWorkedAt;
  return typeof lastWorkedAt === 'number' ? lastWorkedAt : null;
}

function nextWakeAt(pendingWakes: ReturnType<MachineWiringOptions['pendingWakesBySession']>): number | null {
  const fireTimes = pendingWakes.flatMap(({ wakes }) => wakes.filter((wake) => wake.kind !== 'source').map((wake) => wake.nextFireAt));
  return fireTimes.length === 0 ? null : Math.min(...fireTimes);
}

function resolvableLocalAgents(): string[] {
  return listAgentIds().filter((agentId) => cachedAgentResolvability(agentId).resolvable !== false);
}

async function hasFileAt(filePath: string | null): Promise<boolean> {
  if (filePath === null) return false;
  return fsp.access(filePath).then(() => true, () => false);
}

async function readKeyringWithin(
  modelLogins: Pick<ModelLoginAccess, 'readKeyringLogin'>,
  agentId: (typeof EGRESS_GRANT_AGENT_IDS)[number],
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = new Promise<{ refusal: 'timed-out' }>((resolve) => {
    timer = setTimeout(() => resolve({ refusal: 'timed-out' }), timeoutMs);
    timer.unref?.();
  });
  try {
    const keyringOutcome = await Promise.race([
      modelLogins.readKeyringLogin(agentId).catch(() => ({ refusal: 'unreadable' as const })),
      timedOut,
    ]);
    return !('refusal' in keyringOutcome);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function hasLocalLoginForAgent(
  agentId: (typeof EGRESS_GRANT_AGENT_IDS)[number],
  config: GlimmervoidConfig,
  modelLogins: Pick<ModelLoginAccess, 'readKeyringLogin'> | null,
): Promise<boolean> {
  const credentialEnvNames = getAdapter(agentId)?.credentialEnvNames ?? [];
  if (credentialEnvNames.some((envKey) => Boolean(process.env[envKey]?.trim()))) return true;
  const homeDir = os.homedir();
  if (isKeyringLoginAgent(agentId)) {
    if (modelLogins !== null && (await readKeyringWithin(modelLogins, agentId, KEYRING_PROBE_TIMEOUT_MS))) return true;
    return hasFileAt(path.join(homeDir, ...ANTIGRAVITY_TOKEN_FILE_SEGMENTS));
  }
  const accountFolders = (config.agentAccounts ?? []).filter((account) => account.agent === agentId).map((account) => account.folder);
  const candidateFiles = [null, ...accountFolders].map((folder) => modelLoginFileFor(agentId, process.env, homeDir, folder));
  const results = await Promise.all(candidateFiles.map(hasFileAt));
  return results.some(Boolean);
}

async function localLoginAgents(configStore: ConfigStore, modelLogins: Pick<ModelLoginAccess, 'readKeyringLogin'> | null): Promise<string[]> {
  const checks = await Promise.all(EGRESS_GRANT_AGENT_IDS.map(async (agentId) => ((await hasLocalLoginForAgent(agentId, configStore.config, modelLogins)) ? agentId : null)));
  return checks.filter((agentId): agentId is (typeof EGRESS_GRANT_AGENT_IDS)[number] => agentId !== null);
}

function dispatchMachineUpgrade(
  targets: { registry: MachineRegistry; endpoint: ReturnType<typeof createMachineLinkEndpoint>; remoteEgress: RemoteEgressGateway | null },
  route: MachineUpgradeRoute,
  upgrade: { request: IncomingMessage; socket: Duplex; head: Buffer; deviceId: string },
): void {
  if (route === 'machine-egress') {
    if (targets.remoteEgress === null) { upgrade.socket.destroy(); return; }
    targets.remoteEgress.handleWsUpgrade(upgrade.request, upgrade.socket, upgrade.head);
    return;
  }
  if (route === 'machine-hand') { targets.registry.acceptHand(upgrade.request, upgrade.socket, upgrade.head, upgrade.deviceId); return; }
  targets.endpoint.acceptFeed(upgrade.request, upgrade.socket, upgrade.head, upgrade.deviceId);
}

function createLocalHandRuntime({ configStore, build, listSessions, homeChildren, pendingWakesBySession, repositoryKeys, sessionAlerts, modelLogins }: {
  configStore: ConfigStore;
  build: string;
  listSessions: () => Session[];
  homeChildren: () => HomeChildren | null;
  pendingWakesBySession: () => ReturnType<WakeWiring['pendingWakesBySession']>;
  repositoryKeys: ReturnType<typeof createRepositoryKeys>;
  sessionAlerts: ReturnType<typeof createSessionAlerts>;
  modelLogins: Pick<ModelLoginAccess, 'readKeyringLogin'> | null;
}) {
  const activeHands = new Set<HandClient>();
  const lastWorkedAtOf = (sessionId: string): number | null => lastWorkedAtIn(configStore, sessionId);
  const nextSessionWakeAt = (): number | null => nextWakeAt(pendingWakesBySession());
  const machineFacts = () => ({ liveSessionCount: listSessions().filter((session) => session.hasLivePty).length, nextSessionWakeAt: nextSessionWakeAt() });
  const readMachineInfo = async (): Promise<MachineInfo> => {
    const memory = await readMemoryHeadroom();
    return {
      protocol: MACHINE_LINK_PROTOCOL_VERSION,
      minProtocol: MACHINE_LINK_MIN_PROTOCOL_VERSION,
      name: os.hostname(),
      build,
      memoryAvailableMb: memory.ok ? Math.round(memory.headroomBytes / BYTES_PER_MB) : null,
      ...machineFacts(),
    };
  };
  const childNews = { startReplay: (home: Parameters<HomeChildren['startReplay']>[0]) => homeChildren()?.startReplay(home) ?? null };

  async function dialHome(options: DialHomeOptions): Promise<{ ok: true; hand: HandClient } | { ok: false; error: string }> {
    const hand = createHandClient({
      ...options, configPath: configStore.configPath, build, readMachineInfo, machineFacts,
      listSummaries: () => listingOf(listSessions(), { lastWorkedAtOf, repositoryKeyOf: repositoryKeys.keyOf, alertOf: sessionAlerts.alertOf }),
      savedConfigSettled: () => configStore.idle(), homeChildren, childNews,
      localAgents: resolvableLocalAgents,
      localLoginAgents: () => localLoginAgents(configStore, modelLogins),
    });
    const started = await hand.start();
    if (!started.ok) return started;
    activeHands.add(hand);
    hand.done.then(() => { activeHands.delete(hand); }, () => { activeHands.delete(hand); });
    return { ok: true, hand };
  }

  function isTrustedHandDevice(deviceId: string): boolean {
    for (const hand of activeHands) if (hand.linkedDeviceId() === deviceId) return true;
    return readSavedHandDeviceIds(configStore.configPath).has(deviceId);
  }

  return {
    activeHands, lastWorkedAtOf, nextSessionWakeAt, childNews, dialHome, isTrustedHandDevice,
    noteChanged: (sessionId: string): void => { for (const hand of activeHands) hand.noteSessionChanged(sessionId); },
    sendToHome: (home: Parameters<HandClient['sendToHome']>[0], frame: Parameters<HandClient['sendToHome']>[1]): void => {
      for (const hand of activeHands) hand.sendToHome(home, frame);
    },
    stop: (): void => {
      for (const hand of [...activeHands]) hand.stop().catch((stopError: unknown) => console.warn(`[machines] hand stop failed: ${errorMessage(stopError)}`));
      activeHands.clear();
    },
  };
}

function createBroadcastAndUpdateStack({
  configStore, build, version, registry, listSessions, broadcast, notifications, update, readHomeRepositories,
}: Pick<MachineWiringOptions, 'configStore' | 'build' | 'version' | 'listSessions' | 'broadcast' | 'notifications' | 'update'> & {
  registry: MachineRegistry;
  readHomeRepositories: () => ReturnType<ReturnType<typeof createRepositoryKeys>['repositoriesOf']>;
}) {
  const isHomeSession = (sessionId: string): boolean => listSessions().some(({ id }) => id === sessionId);
  const alerts = createMachineAlerts({ notifications, isHomeSession });
  let updateSync: ReturnType<typeof createMachineUpdateSync> | null = null;
  const machineBroadcast = createMachineBroadcast({ registry, readHomeRepositories, broadcast, alerts, updateNoticeOf: (machineId) => updateSync?.noticeOf(machineId) ?? null });
  updateSync = createOptionalUpdateSync({ configStore, build, version, registry, update, onNoticeChanged: machineBroadcast.noteMachineUpdateChanged });
  return { isHomeSession, alerts, machineBroadcast, stopUpdateSync: () => { updateSync?.stop(); } };
}

function createEndpointAndVault({
  isLinkBack, configStore, build, remoteAuth, listSessions, childMachines, localHands, repositoryKeys, sessionAlerts, machineBroadcast, isRemoteRequest,
}: Pick<MachineWiringOptions, 'configStore' | 'build' | 'remoteAuth' | 'listSessions'> & Pick<MachineRegistry, 'isLinkBack'> & {
  childMachines: ReturnType<typeof createChildMachines>;
  localHands: ReturnType<typeof createLocalHandRuntime>;
  repositoryKeys: ReturnType<typeof createRepositoryKeys>;
  sessionAlerts: ReturnType<typeof createSessionAlerts>;
  machineBroadcast: ReturnType<typeof createMachineBroadcast>;
  isRemoteRequest: (request: IncomingMessage) => boolean;
}) {
  const endpoint = createMachineLinkEndpoint({
    listSessions, lastWorkedAtOf: localHands.lastWorkedAtOf, repositoryKeyOf: repositoryKeys.keyOf, alertOf: sessionAlerts.alertOf,
    savedConfigSettled: () => configStore.idle(), nextSessionWakeAt: localHands.nextSessionWakeAt, build, isRemoteRequest,
    isDeviceTrusted: remoteAuth.isDeviceTrusted, childNews: localHands.childNews,
    onVaultHomeJoined: (home) => sharedVault.homeJoined(home),
  });
  const sharedVault = createSharedVault({
    isLinkBack, configStore, machines: childMachines, listSessions, isListedOn: machineBroadcast.isSessionOf,
    isDeviceTrusted: remoteAuth.isDeviceTrusted, isVaultHomeConnected: endpoint.isVaultHomeConnected, sendToHome: endpoint.sendToHome,
  });
  return { endpoint, sharedVault };
}

function createMachineWiring({ configStore, build, version, remoteListenerPort, remoteAuth, listSessions, homeChildren, pendingWakesBySession, broadcast, notifications, update, remoteEgress = null, sharedEgressAuthority = null, modelLogins = null }: MachineWiringOptions) {
  const linkBackGrants = remoteAuth.linkBackGrants === undefined ? null : { ...remoteAuth.linkBackGrants, ownName: os.hostname().slice(0, MACHINE_NAME_MAX_CHARS) };
  const registry = createMachineRegistry({ configStore, ownBuild: build, hasOpenView: (machineId) => frames.hasOpenForward(machineId), isDeviceTrusted: remoteAuth.isDeviceTrusted, linkBackGrants });
  const repositoryKeys = createRepositoryKeys((projectPath) => {
    for (const session of listSessions()) if (session.path === projectPath) { endpoint.noteSessionChanged(session.id); localHands.noteChanged(session.id); }
  });
  const readHomeRepositories = () => repositoryKeys.repositoriesOf(homeProjectPaths(configStore, listSessions));
  const { isHomeSession, alerts, machineBroadcast, stopUpdateSync } = createBroadcastAndUpdateStack({
    configStore, build, version, registry, listSessions, broadcast, notifications, update, readHomeRepositories,
  });
  const sessionAlerts = createSessionAlerts({
    isListedSession: isHomeSession,
    onChanged: (sessionId) => { endpoint.noteSessionChanged(sessionId); localHands.noteChanged(sessionId); },
  });
  const localHands = createLocalHandRuntime({ configStore, build, listSessions, homeChildren, pendingWakesBySession, repositoryKeys, sessionAlerts, modelLogins });
  const frames = createMachineFrames({ registry, ...remoteAuth });
  const isRemoteRequest = (request: IncomingMessage): boolean => request.socket.localPort === remoteListenerPort();
  let stopUpdateRoutes = () => {};
  const childMachines = createChildMachines(registry, remoteAuth.isDeviceTrusted);
  const { endpoint, sharedVault } = createEndpointAndVault({
    isLinkBack: registry.isLinkBack, configStore, build, remoteAuth, listSessions, childMachines, localHands, repositoryKeys, sessionAlerts, machineBroadcast, isRemoteRequest,
  });

  return {
    childMachines,
    shareVault: sharedVault.share,
    sendToHome: (home: Parameters<typeof endpoint.sendToHome>[0], frame: Parameters<HandClient['sendToHome']>[1]): void => {
      endpoint.sendToHome(home, frame);
      localHands.sendToHome(home, frame);
    },
    mountPreAuthRoutes: (app: Express): void => { remoteEgress?.mountRoutes(app); },
    mountRoutes: (app: Express, refusalOfCaller: RefuseNonLocalCaller): void => {
      endpoint.mountRoutes(app);
      stopUpdateRoutes = mountLinkedHomeRoutes(app, { acceptLinkBack: registry.acceptLinkBack, homeChildren, homeVault: sharedVault.current, listSessions, update, version, isRemoteRequest, deviceIdOf: (request) => remoteAuth.authenticate(request).device?.id ?? null }).stop;
      mountLinkedMachineRoutes(app, registry, refusalOfCaller);
    },
    entryOf: (machineId: string): MachineEntry | null => registry.outboundEntryOf(machineId),
    snapshotMessage: machineBroadcast.snapshotMessage,
    noteNotificationChange: sessionAlerts.noteNotificationChange,
    hasActiveAgents: alerts.hasActiveAgents,
    frames, ...createMachineRequests(registry, frames),
    acceptUpgrade: (route: MachineUpgradeRoute, request: IncomingMessage, socket: Duplex, head: Buffer, deviceId: string): void => {
      dispatchMachineUpgrade({ registry, endpoint, remoteEgress }, route, { request, socket, head, deviceId });
    },
    dialHome: localHands.dialHome,
    isTrustedHomeDevice: (deviceId: string, linkKind?: LinkedHomeKind): boolean => (
      linkKind === 'hand' ? localHands.isTrustedHandDevice(deviceId) : remoteAuth.isDeviceTrusted(deviceId)
    ),
    closeUntrusted: (): void => { endpoint.closeUntrustedFeeds(); frames.closeRefused(); registry.closeUntrusted(); remoteEgress?.revokeUntrusted(); },
    noteSessionMessage: (message: { type?: unknown; id?: unknown }): void => noteHomeSessionMessage(
      message,
      (sessionId) => { endpoint.noteSessionChanged(sessionId); localHands.noteChanged(sessionId); },
      machineBroadcast.noteHomeProjectsChanged,
    ),
    applyConfig: (config: GlimmervoidConfig): void => { registry.applyConfig(config); machineBroadcast.noteHomeProjectsChanged(); },
    stop: async (): Promise<void> => {
      stopUpdateSync(); stopUpdateRoutes(); localHands.stop(); registry.stop(); machineBroadcast.stop(); endpoint.stop(); remoteEgress?.stop();
      await sharedEgressAuthority?.dispose().catch((disposeError: unknown) => console.warn(`[machines] egress CA cleanup failed: ${errorMessage(disposeError)}`));
    },
  };
}

type MachineWiring = ReturnType<typeof createMachineWiring>;

export { createMachineWiring };
export type { MachineWiring };
