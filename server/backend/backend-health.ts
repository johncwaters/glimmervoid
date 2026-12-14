import type { WebSocket } from 'ws';
import type { Session } from '../../session/sessions.ts';
import type { DataSocketViewerState, MemoryReading } from '../core/memory-admission-core.ts';
import { hasOpenSessionViewer, isWithinHibernationGrace } from '../core/memory-admission-core.ts';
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

interface BackendHealthDependencies {
  sessions: Map<string, HealthSession>;
  sessionDataClients: Map<string, Map<WebSocket, unknown>>;
  sessionViewerStates?: (id: string) => readonly DataSocketViewerState[];
  lastTerminalViewerLeftAtMs?: Map<string, number>;
  nowMs?: () => number;
  idleHibernation?: IdleHibernationOptions;
  logger?: Pick<Console, 'log'>;
}

interface BackendHealth {
  runIdleHibernationSweep(): Promise<string[]>;
  healthInterval: NodeJS.Timeout;
}

function createBackendHealth(dependencies: BackendHealthDependencies): BackendHealth {
  let hibernationSweepInFlight: Promise<string[]> | null = null;

  function hasActiveSessionViewer(id: string): boolean {
    if (dependencies.sessionViewerStates) {
      return hasOpenSessionViewer(dependencies.sessionViewerStates(id));
    }
    const clients = dependencies.sessionDataClients.get(id);
    if (!clients) return false;
    return hasOpenSessionViewer([...clients.values()].map((viewer) => ({ isClaimed: viewer !== null, isOutputPaused: true })));
  }

  function recordSweepSnooze(id: string, headroomBytes: number): void {
    const logger = dependencies.logger ?? console;
    logger.log(`[health] snoozed session ${id} (path=memory, headroom=${Math.round(headroomBytes / (1024 * 1024))}MB)`);
  }

  function isEligibleForHibernation(id: string, session: HealthSession, nowMs: number): boolean {
    if (session.ephemeral || !session.hasLivePty || !session.resumeSessionId) return false;
    if (session.state !== STATES.IDLE && session.state !== STATES.COMPLETE) return false;
    if (hasActiveSessionViewer(id)) return false;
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
    recordSweepSnooze(oldestVictim.id, reading.headroomBytes);
    return [oldestVictim.id];
  }

  const healthInterval = setInterval(() => {
    if (dependencies.idleHibernation && hibernationSweepInFlight === null) {
      hibernationSweepInFlight = runIdleHibernationSweep()
        .catch(() => [])
        .finally(() => { hibernationSweepInFlight = null; });
    }
  }, HIBERNATION_SWEEP_INTERVAL_MS);
  healthInterval.unref();

  return { runIdleHibernationSweep, healthInterval };
}

export { createBackendHealth, resolveHeadroomReader, setDefaultHeadroomReader };
