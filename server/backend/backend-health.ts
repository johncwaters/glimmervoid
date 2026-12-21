import type { WebSocket } from 'ws';
import type { Session } from '../../session/sessions.ts';
import { setSyncExecObserver } from '../child-process-safe.ts';
import { buildStallTelemetryProperties } from '../core/hang-watchdog-core.ts';
import type { DataSocketViewerState, MemoryReading } from '../core/memory-admission-core.ts';
import { hasOpenSessionViewer, isWithinHibernationGrace } from '../core/memory-admission-core.ts';
import { startHangWatchdog } from '../hang-watchdog.ts';
import type { Telemetry } from '../telemetry.ts';
import { STATES } from '../../shared/states.ts';
import { clock } from '../../shared/clock.ts';

const HIBERNATION_SWEEP_INTERVAL_MS = 10000;

type HeadroomReader = () => Promise<MemoryReading>;
let defaultHeadroomReader: HeadroomReader | null = null;

function setDefaultHeadroomReader(reader: HeadroomReader | null): void {
  defaultHeadroomReader = reader;
}

function resolveHeadroomReader(fallback: HeadroomReader): HeadroomReader {
  return defaultHeadroomReader ?? fallback;
}

interface HealthSession {
  readonly id: string;
  readonly state: Session['state'];
  readonly stateSince: number;
  readonly hasTerminal: boolean;
  readonly hasLivePty: boolean;
  readonly resumeSessionId: string | null;
  readonly ephemeral?: boolean;
  readonly hasBackgroundWork: boolean;
  readonly hasLiveChildren: boolean;
  snooze(cause: 'memory'): { ok: boolean; reason?: string };
}

interface IdleHibernationOptions {
  headroomFloorBytes: number;
  readHeadroom: () => Promise<MemoryReading>;
}

interface BackendHangWatchdogOptions {
  storeFilePath: string;
  packageRoot: string;
  telemetry: Pick<Telemetry, 'capture'>;
}

interface BackendHealthDependencies {
  sessions: Map<string, HealthSession>;
  sessionDataClients: Map<string, Map<WebSocket, unknown>>;
  sessionViewerStates?: (id: string) => readonly DataSocketViewerState[];
  lastTerminalViewerLeftAtMs?: Map<string, number>;
  nowMs?: () => number;
  idleHibernation?: IdleHibernationOptions;
  hangWatchdog?: BackendHangWatchdogOptions;
  logger?: Partial<Pick<Console, 'log' | 'warn'>>;
}

interface BackendHealth {
  runIdleHibernationSweep(): Promise<string[]>;
  healthInterval: NodeJS.Timeout;
  stop(): Promise<void>;
}

function recordSweepSnooze(logger: Partial<Pick<Console, 'log' | 'warn'>>, id: string, headroomBytes: number): void {
  logger.log?.(`[health] snoozed session ${id} (path=memory, headroom=${Math.round(headroomBytes / (1024 * 1024))}MB)`);
}

function hasActiveSessionViewer(dependencies: BackendHealthDependencies, id: string): boolean {
  if (dependencies.sessionViewerStates) return hasOpenSessionViewer(dependencies.sessionViewerStates(id));
  const clients = dependencies.sessionDataClients.get(id);
  if (!clients) return false;
  return hasOpenSessionViewer([...clients.values()].map((viewer) => ({ isClaimed: viewer !== null, isOutputPaused: true })));
}

function startBackendHangWatchdog(
  options: BackendHangWatchdogOptions | undefined,
  logger: Partial<Pick<Console, 'log' | 'warn'>>,
) {
  if (!options) return null;
  return startHangWatchdog({
    storeFilePath: options.storeFilePath,
    packageRoot: options.packageRoot,
    env: process.env,
    enabled: !process.env.NODE_TEST_CONTEXT,
    registerSyncExecObserver: setSyncExecObserver,
    onObservation: (observation) => {
      options.telemetry.capture('server_event_loop_stall', buildStallTelemetryProperties(observation));
    },
    logger,
  });
}

function createBackendHealth(dependencies: BackendHealthDependencies): BackendHealth {
  let hibernationSweepInFlight: Promise<string[]> | null = null;

  function isEligibleForHibernation(id: string, session: HealthSession, nowMs: number): boolean {
    if (session.ephemeral || !session.hasLivePty || !session.resumeSessionId) return false;
    if (session.state !== STATES.IDLE && session.state !== STATES.COMPLETE) return false;
    if (hasActiveSessionViewer(dependencies, id)) return false;
    if (isWithinHibernationGrace({
      stateSinceMs: session.stateSince,
      lastViewerLeftAtMs: dependencies.lastTerminalViewerLeftAtMs?.get(id),
      nowMs,
    })) return false;
    if (session.hasBackgroundWork) return false;
    if (session.hasLiveChildren) return false;
    return true;
  }

  async function runIdleHibernationSweep(): Promise<string[]> {
    const config = dependencies.idleHibernation;
    if (!config) return [];
    const { headroomFloorBytes, readHeadroom } = config;
    if (headroomFloorBytes <= 0) return [];
    if (dependencies.lastTerminalViewerLeftAtMs) {
      for (const trackedSessionId of dependencies.lastTerminalViewerLeftAtMs.keys()) {
        if (!dependencies.sessions.has(trackedSessionId)) dependencies.lastTerminalViewerLeftAtMs.delete(trackedSessionId);
      }
    }
    const reading = await readHeadroom();
    if (!reading.ok || reading.headroomBytes >= headroomFloorBytes) return [];
    const nowMs = dependencies.nowMs ? dependencies.nowMs() : clock.nowMs();
    let oldestVictim: { id: string; session: HealthSession } | null = null;
    for (const [id, session] of dependencies.sessions) {
      if (!isEligibleForHibernation(id, session, nowMs)) continue;
      if (oldestVictim !== null && session.stateSince >= oldestVictim.session.stateSince) continue;
      oldestVictim = { id, session };
    }
    if (oldestVictim === null || !oldestVictim.session.snooze('memory').ok) return [];
    recordSweepSnooze(dependencies.logger ?? console, oldestVictim.id, reading.headroomBytes);
    return [oldestVictim.id];
  }

  const healthInterval = setInterval(() => {
    if (dependencies.idleHibernation && hibernationSweepInFlight === null) {
      hibernationSweepInFlight = runIdleHibernationSweep().catch(() => []).finally(() => { hibernationSweepInFlight = null; });
    }
  }, HIBERNATION_SWEEP_INTERVAL_MS);
  healthInterval.unref();
  const hangWatchdog = startBackendHangWatchdog(dependencies.hangWatchdog, dependencies.logger ?? console);

  return {
    runIdleHibernationSweep,
    healthInterval,
    stop: () => {
      clearInterval(healthInterval);
      return hangWatchdog ? hangWatchdog.stop() : Promise.resolve();
    },
  };
}

export { createBackendHealth, resolveHeadroomReader, setDefaultHeadroomReader };
