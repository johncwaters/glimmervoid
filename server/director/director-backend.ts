import type { HookRouter } from '../../detection/hook-source.ts';
import type { Session } from '../../session/sessions.ts';
import { errorMessage } from '../../shared/text.ts';
import type { ConfigStore, GlimmervoidConfig } from '../config-store.ts';
import { glimmervoidStatePath } from '../glimmervoid-state.ts';
import { laneAccessConfigOf } from '../lanes/core/lane-permissions-core.ts';
import { createLaneSpawn } from '../lanes/lane-spawn.ts';
import type { createSpawnGate } from '../spawn-gate.ts';
import type { TracePage, TracePageRequest } from '../trace/trace-record-store.ts';
import type { DirectorPlanLimitReading } from './core/director-core.ts';
import { createDirectorWiring, type DirectorWiring } from './director-wiring.ts';

const DIRECTOR_LANE_TOOLS = Object.freeze(['Read', 'Write']);

export interface BackendDirectorDeps {
  config: GlimmervoidConfig;
  configStore: ConfigStore;
  sessions: Map<string, Session>;
  agentSessions: Map<string, Session>;
  directorSessions: Map<string, Session>;
  closeSessionDataClients: (id: string) => void;
  hookRouter: HookRouter;
  getHookPort: () => number | null;
  spawnGate: ReturnType<typeof createSpawnGate>;
  recordLane: (sessionId: string, lane: string, vendor?: string) => void;
  readPlanLimits: () => readonly DirectorPlanLimitReading[];
  traceWiring?: { readTracePage: (sessionId: string, request: TracePageRequest) => Promise<TracePage> } | null;
  broadcastControl: (message: Record<string, unknown>) => void;
  logger: Pick<Console, 'warn'>;
}

export function createBackendDirector(deps: BackendDirectorDeps): DirectorWiring {
  const spawnLane = createLaneSpawn({
    sessions: deps.directorSessions,
    laneName: 'director',
    recordLane: deps.recordLane,
    closeSessionDataClients: deps.closeSessionDataClients,
    hookRouter: deps.hookRouter,
    getHookPort: deps.getHookPort,
    spawnGate: deps.spawnGate,
    getLaneAccessConfig: () => laneAccessConfigOf(deps.configStore.config),
    getSaneYoloUnreadablePaths: () => deps.configStore.config.saneYoloUnreadablePaths ?? [],
    allowTools: DIRECTOR_LANE_TOOLS,
  });

  const director = createDirectorWiring({
    statePath: glimmervoidStatePath('director-state.json'),
    getConfig: () => deps.config,
    updateDirectorMode: (mode) => {
      const saved = deps.configStore.save((draft) => {
        const current = typeof draft.director === 'object' && draft.director !== null ? draft.director : {};
        draft.director = { ...current, mode };
      });
      if (saved) {
        deps.config.director = saved.director;
        deps.broadcastControl({ type: 'settings-updated', settings: deps.configStore.getSettings() });
      }
    },
    listSessions: () => [...deps.sessions.values(), ...deps.agentSessions.values()],
    findSession: (sessionId) => deps.sessions.get(sessionId) ?? deps.agentSessions.get(sessionId) ?? null,
    readPlanLimits: deps.readPlanLimits,
    readTracePage: deps.traceWiring?.readTracePage ?? null,
    spawnLane,
    broadcastControl: deps.broadcastControl,
    logger: deps.logger,
  });

  director.load().catch((error: unknown) => {
    deps.logger.warn(`[director] failed to load state: ${errorMessage(error)}`);
  });
  return director;
}
