import { createStopperCollector } from '../core/shutdown-core.ts';
import type { StopperEntry } from '../core/shutdown-core.ts';
import { leaveAgentsRunning } from '../../session/session-takeover.ts';
import type { Session } from '../../session/sessions.ts';
import type { SessionEndCause } from '../../shared/contracts/telemetry.ts';

interface ShutdownSession {
  destroy(cause: SessionEndCause): void;
  _killReap?: Promise<unknown> | null;
}

interface Stoppable {
  stop: () => unknown;
}

interface ShutdownOptions {
  keepsAgents: boolean;
}

interface BackendShutdownDependencies {
  cancelAutoResume: () => void;
  cancelPostTurnLeftoverCleanup?: () => void;
  health: Stoppable;
  getStopConfigWatch: () => (() => void) | null;
  remoteAuth: { stop: () => unknown } | null;
  stopUpdateCheck: () => void;
  stopUpdateApply?: () => unknown;
  notificationManager: { destroy: () => void };
  phoneAlerts: { stop: () => void; idle: () => unknown };
  sessions: Map<string, ShutdownSession>;
  agentSessions: Map<string, ShutdownSession>;
  reviewSessions: Map<string, ShutdownSession>;
  investigationSessions: Map<string, ShutdownSession>;
  taskTitleSessions?: Map<string, ShutdownSession>;
  taskTitleRefiner?: Stoppable | null;
  branchGc: Stoppable;
  posthog: { stopPoller: () => unknown };
  myPrs?: { stopPoller: () => unknown } | null;
  packStore?: { stop: () => unknown } | null;
  packSources?: { stop: () => unknown } | null;
  packLaunchers?: { stop: () => unknown } | null;
  packEngines?: { stop: () => unknown } | null;
  workflows?: { stopPoller: () => unknown } | null;
  usage: Stoppable;
  verification?: Stoppable | null;
  starHint?: Stoppable | null;
  speechEngine?: Stoppable | null;
  traceWiring?: Stoppable | null;
  uploadsWiring?: Stoppable | null;
  sessionDisplays?: Stoppable | null;
  terminalKeeper?: { stop: (options: ShutdownOptions & { sessionsReaped: Promise<unknown> }) => Promise<void> } | null;
  sessionsKeptThroughRestart?: () => Session[];
  previewUpgrades?: Stoppable | null;
  machines?: Stoppable | null;
  whiteboards?: { stopFollowingLinkedFolders: () => void; close: () => Promise<void> } | null;
  traceChangeBroadcast?: Stoppable | null;
  configStore?: { idle: () => unknown };
  savedPlacementsSettled?: () => Promise<void>;
  savedSpawnedChildrenSettled?: () => Promise<void>;
  bootWork: Promise<unknown>[];
  ownedPaths: { idle: () => unknown };
  heartbeat: { stop: () => void };
  outcomes?: Stoppable | null;
  telemetry?: Stoppable | null;
  watcherLink?: Stoppable | null;
  idleRestart?: Stoppable | null;
  githubConnectionAlerts?: Stoppable | null;
  diskAlerts?: Stoppable | null;
  telegramInbound?: Stoppable | null;
  watchBridge?: Stoppable | null;
  remoteListenerPortFile?: Stoppable | null;
  controlWss: CloseableWebSocketServer;
  dataWss: CloseableWebSocketServer;
  transferWss: CloseableWebSocketServer;
}

interface CloseableWebSocketServer {
  clients?: Iterable<{ terminate: () => void }>;
  close: () => void;
}

function closeWebSocketServer(wss: CloseableWebSocketServer): void {
  for (const client of wss.clients ?? []) client.terminate();
  wss.close();
}

interface ShutdownOutcome {
  reaps: Promise<unknown>[];
  stoppers: StopperEntry[];
}

function destroySessions(sessionMaps: Map<string, ShutdownSession>[], pendingReaps: Promise<unknown>[]): void {
  for (const sessions of sessionMaps) {
    for (const session of sessions.values()) {
      session.destroy('server_stopped');
      if (session._killReap) pendingReaps.push(session._killReap);
    }
  }
}

function addOptionalStopper(stoppers: ReturnType<typeof createStopperCollector>, name: string, target: Stoppable | null | undefined): void {
  if (target) stoppers.add(name, () => target.stop());
}

function addStopperAfterReaps(stoppers: ReturnType<typeof createStopperCollector>, name: string, pendingReaps: readonly Promise<unknown>[], stop: () => unknown): void {
  stoppers.add(name, async () => {
    await Promise.allSettled([...pendingReaps]);
    return stop();
  });
}

function addSavedStateStoppers(stoppers: ReturnType<typeof createStopperCollector>, { savedPlacementsSettled, savedSpawnedChildrenSettled, configStore }: BackendShutdownDependencies): void {
  if (savedPlacementsSettled) stoppers.add('placed-children', savedPlacementsSettled);
  if (savedSpawnedChildrenSettled) stoppers.add('spawned-children', savedSpawnedChildrenSettled);
  if (configStore) stoppers.add('config-store', () => configStore.idle());
}

function stopRecovering({ cancelAutoResume, sessionsKeptThroughRestart }: BackendShutdownDependencies, options?: ShutdownOptions): void {
  cancelAutoResume();
  if (options?.keepsAgents) leaveAgentsRunning(sessionsKeptThroughRestart?.() ?? []);
}

function addTerminalKeeperStopper(stoppers: ReturnType<typeof createStopperCollector>, { terminalKeeper }: BackendShutdownDependencies, pendingReaps: readonly Promise<unknown>[], options?: ShutdownOptions): void {
  if (!terminalKeeper) return;
  const keepsAgents = options?.keepsAgents ?? false;
  stoppers.add('terminal-keeper', () => terminalKeeper.stop({ keepsAgents, sessionsReaped: Promise.allSettled([...pendingReaps]) }));
}

function addBackgroundServiceStoppers(stoppers: ReturnType<typeof createStopperCollector>, dependencies: BackendShutdownDependencies): void {
  addOptionalStopper(stoppers, 'task-title', dependencies.taskTitleRefiner);
  addOptionalStopper(stoppers, 'watcher-link', dependencies.watcherLink);
  addOptionalStopper(stoppers, 'idle-restart', dependencies.idleRestart);
  addOptionalStopper(stoppers, 'github-connection-alerts', dependencies.githubConnectionAlerts);
  addOptionalStopper(stoppers, 'disk-alerts', dependencies.diskAlerts);
  addOptionalStopper(stoppers, 'telegram-inbound', dependencies.telegramInbound);
  addOptionalStopper(stoppers, 'watch-bridge', dependencies.watchBridge);
  addOptionalStopper(stoppers, 'remote-listener-port-file', dependencies.remoteListenerPortFile);
}

function createBackendShutdown(dependencies: BackendShutdownDependencies): (options?: ShutdownOptions) => ShutdownOutcome {
  let isShuttingDown = false;

  return function shutdown(options?: ShutdownOptions): ShutdownOutcome {
    if (isShuttingDown) return { reaps: [], stoppers: [] };
    isShuttingDown = true;
    const stoppers = createStopperCollector();
    stopRecovering(dependencies, options);
    dependencies.cancelPostTurnLeftoverCleanup?.();
    stoppers.add('health', () => dependencies.health.stop());
    const stopConfigWatch = dependencies.getStopConfigWatch();
    if (stopConfigWatch) stopConfigWatch();
    addOptionalStopper(stoppers, 'remote-auth', dependencies.remoteAuth);
    dependencies.stopUpdateCheck();
    if (dependencies.stopUpdateApply) stoppers.add('update-apply', () => dependencies.stopUpdateApply?.());

    dependencies.notificationManager.destroy();
    dependencies.phoneAlerts.stop();
    const pendingReaps: Promise<unknown>[] = [];
    destroySessions([dependencies.sessions], pendingReaps);
    addBackgroundServiceStoppers(stoppers, dependencies);
    stoppers.add('branch-gc', () => dependencies.branchGc.stop());
    destroySessions([dependencies.agentSessions, dependencies.reviewSessions], pendingReaps);
    stoppers.add('posthog', () => dependencies.posthog.stopPoller());
    if (dependencies.myPrs) stoppers.add('my-prs', () => dependencies.myPrs?.stopPoller());
    addOptionalStopper(stoppers, 'packs', dependencies.packStore);
    addOptionalStopper(stoppers, 'pack-sources', dependencies.packSources);
    addOptionalStopper(stoppers, 'pack-launchers', dependencies.packLaunchers);
    addOptionalStopper(stoppers, 'pack-engines', dependencies.packEngines);
    if (dependencies.workflows) stoppers.add('workflows', () => dependencies.workflows?.stopPoller());
    stoppers.add('usage', () => dependencies.usage.stop());
    addOptionalStopper(stoppers, 'verification', dependencies.verification);
    addOptionalStopper(stoppers, 'star-hint', dependencies.starHint);
    addOptionalStopper(stoppers, 'speech-engine', dependencies.speechEngine);
    destroySessions([dependencies.investigationSessions], pendingReaps);
    dependencies.traceChangeBroadcast?.stop();
    if (dependencies.traceWiring) {
      const traceWiring = dependencies.traceWiring;
      addStopperAfterReaps(stoppers, 'trace', pendingReaps, () => traceWiring.stop());
    }
    addOptionalStopper(stoppers, 'uploads', dependencies.uploadsWiring);
    addOptionalStopper(stoppers, 'displays', dependencies.sessionDisplays);
    for (const upgradeOwner of [dependencies.previewUpgrades, dependencies.machines]) upgradeOwner?.stop();
    if (dependencies.whiteboards) {
      const whiteboards = dependencies.whiteboards;
      whiteboards.stopFollowingLinkedFolders();
      addStopperAfterReaps(stoppers, 'whiteboards', pendingReaps, () => whiteboards.close());
    }

    addTerminalKeeperStopper(stoppers, dependencies, pendingReaps, options);
    stoppers.add('phone-alerts', () => dependencies.phoneAlerts.idle());
    destroySessions([dependencies.taskTitleSessions ?? new Map()], pendingReaps);
    addOptionalStopper(stoppers, 'outcomes', dependencies.outcomes);
    addOptionalStopper(stoppers, 'telemetry', dependencies.telemetry);
    dependencies.heartbeat.stop();
    closeWebSocketServer(dependencies.controlWss);
    closeWebSocketServer(dependencies.dataWss);
    closeWebSocketServer(dependencies.transferWss);
    stoppers.add('boot-work', async () => {
      await Promise.allSettled(dependencies.bootWork);
      return dependencies.ownedPaths.idle();
    });
    addSavedStateStoppers(stoppers, dependencies);
    return { reaps: pendingReaps, stoppers: stoppers.entries() };
  };
}

export { createBackendShutdown };
export type { ShutdownOptions };
