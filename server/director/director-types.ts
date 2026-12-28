import type { Session } from '../../session/sessions.ts';
import type {
  DirectorLessonScope,
  DirectorPersistedState,
  DirectorProposalDecision,
  DirectorStateSnapshot,
} from '../../shared/contracts/director.ts';
import type { createJsonStateStore } from '../json-file.ts';
import type { LaneSpawn } from '../lanes/lane-spawn.ts';
import type { TracePage, TracePageRequest } from '../trace/trace-record-store.ts';
import type { DirectorPlanLimitReading, UsageGuardResult } from './core/director-core.ts';

export type DirectorSession = Pick<
  Session,
  | 'id'
  | 'name'
  | 'path'
  | 'agentId'
  | 'accountIdInUse'
  | 'ephemeral'
  | 'state'
  | 'isWaitingOnRateLimit'
  | '_usageLimit'
  | '_destroyed'
  | 'hasPendingPaste'
  | 'isDeliveryInFlight'
  | 'deliver'
  | 'on'
> & { hasUnsentComposerText?: () => boolean };

export interface DirectorWiringDeps {
  statePath: string;
  getConfig: () => { director?: unknown; sessionOrder?: readonly string[]; projects?: readonly { id?: string }[] };
  updateDirectorMode?: (mode: 'learning' | 'autonomous') => void;
  listSessions: () => readonly DirectorSession[];
  findSession: (sessionId: string) => DirectorSession | null;
  readPlanLimits: () => readonly DirectorPlanLimitReading[];
  readTracePage?: ((sessionId: string, request: TracePageRequest) => Promise<TracePage>) | null;
  spawnLane?: LaneSpawn | null;
  broadcastControl: (message: Record<string, unknown>) => void;
  nowMs?: () => number;
  makeId?: () => string;
  logger?: Pick<Console, 'warn'>;
}

export interface DirectorActionOutcome {
  ok: boolean;
  error?: string;
}

export interface DirectorDecideProposalInput {
  proposalId: string;
  decision: DirectorProposalDecision;
  editedPrompt?: string;
  lessonNote?: string;
}

export interface DirectorLessonMutationInput {
  action: 'upsert' | 'delete';
  id?: string;
  scope?: DirectorLessonScope;
  projectPath?: string | null;
  text?: string;
  enabled?: boolean;
}

export interface DirectorWiring {
  load(): Promise<void>;
  attachSession(session: DirectorSession): void;
  getSnapshot(): DirectorStateSnapshot;
  decideProposal(input: DirectorDecideProposalInput): Promise<DirectorActionOutcome>;
  scanLessons(sessionIds?: readonly string[]): Promise<DirectorActionOutcome>;
  mutateLesson(input: DirectorLessonMutationInput): Promise<DirectorActionOutcome>;
  resetSession(sessionId: string): Promise<DirectorActionOutcome>;
  notifyConfigChanged(): void;
  stop(): Promise<void>;
}

export interface SessionCounters {
  nudgesSent: number;
  lastNudgeAtMs: number | null;
}

export type DirectorLifecycle = 'idle' | 'scanning' | 'stopped';

export interface DirectorRuntime {
  deps: DirectorWiringDeps;
  nowMs: () => number;
  makeId: () => string;
  logger: Pick<Console, 'warn'>;
  store: ReturnType<typeof createJsonStateStore>;
  persisted: DirectorPersistedState;
  countersBySession: Map<string, SessionCounters>;
  activeControllers: Set<AbortController>;
  evalControllersBySession: Map<string, AbortController>;
  turnGenerationBySession: Map<string, number>;
  memoryResetEpochBySession: Map<string, number>;
  attachedSessionById: Map<string, DirectorSession>;
  evaluatingSessions: Set<string>;
  lifecycle: DirectorLifecycle;
  lastBroadcastConfigKey: string;
  lastUsageGuard: UsageGuardResult;
}
