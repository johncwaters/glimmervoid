import type { Session } from '../../session/sessions.ts';
import type { AgentApiVerb, AgentPacksRequest, AgentSettingsReply, AgentSettingsRequest } from '../../shared/contracts/session.ts';
import type { MyPrsSnapshot } from '../../shared/contracts/my-prs.ts';
import type { TeamReviewStatus } from '../../shared/contracts/team-review.ts';
import type { GlimmervoidConfig, ProjectEntry } from '../config-store.ts';
import type { ControlMessageRecord } from '../core/control-replay-core.ts';
import type { AgentReplyOf, AgentRequestOf, ChildEndCause } from '../core/agent-api-core.ts';
import type { AgentChannel, ChannelSide } from '../core/child-channel-core.ts';
import type { RecordLane, SpawnGate } from '../lanes/ephemeral-session.ts';
import type { SessionSpawnOverrides } from '../session/session-factory.ts';
import type { SessionDocsPort } from '../session/session-docs-wiring.ts';
import type { MemoryAdmission } from '../spawn-gate.ts';
import type { WhiteboardPort } from '../whiteboard/whiteboard-wiring.ts';
import type { SecretsBroker } from '../secrets/secrets-broker.ts';
import type { RaceLauncher } from '../race/race-launch.ts';
import type { RaceWiring } from '../race/race-wiring.ts';
import type { WargamesLauncher } from '../wargames/wargames-launch.ts';
import type { WargamesRunner } from '../wargames/wargames-runner.ts';
import type { WhyLookup } from '../why-lookup.ts';
import type { ReviewPort } from '../review/review-wiring.ts';
import type { GitWorkspaceInstance } from '../git/git-workspace.ts';
import type { FileClaims } from '../file-claims.ts';
import type { VerificationWiring } from '../verification/verification-wiring.ts';
import type { SessionDisplays } from '../session/session-displays.ts';
import type { SessionPreviews } from '../session/session-previews.ts';
import type { CodemapService } from '../codemap/codemap-wiring.ts';
import type { BranchWiring } from '../board-session/branch-wiring.ts';
import type { BoardAsks } from '../whiteboard/board-ask.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';

const AGENT_LANE_TAG = 'agent-spawn';

type MakeSession = (
  project: ProjectEntry,
  config: GlimmervoidConfig,
  overrides?: SessionSpawnOverrides,
) => Session;

type ReviewRequestReply = { ok: true; key: string; status: 'queued' | 'running' } | { ok: false; error: string };

interface AgentOperatorStatePort {
  requestReview(reference: { repo: string; number: number }): Promise<ReviewRequestReply>;
  teamReviewStatus(): TeamReviewStatus;
  myPrsStatus(): MyPrsSnapshot | null;
  readSettings(request: AgentSettingsRequest): AgentSettingsReply;
  readPacks(request: AgentPacksRequest): Promise<{ text: string; hasProblem: boolean }>;
  previewPackPage(packDir: string): Promise<{ ok: true; pagePath: string; url: string } | { ok: false; error: string }>;
}

interface AgentApiWiringOptions {
  config: GlimmervoidConfig;
  agentSessions: Map<string, Session>;
  listAllSessions: () => Session[];
  listBoardSessions: () => Session[];
  makeSession: MakeSession;
  wireSessionEvents: (session: Session) => void;
  closeSessionDataClients: (id: string) => void;
  broadcastControl: (message: ControlMessageRecord) => void;
  spawnGate: SpawnGate;
  recordLane?: RecordLane | null;
  sessionDocs: SessionDocsPort;
  memoryAdmission?: Pick<MemoryAdmission, 'describeShortfallNow'> | null;
  operatorState?: AgentOperatorStatePort | null;
  whiteboards?: Pick<WhiteboardPort, 'handleAgent' | 'putWithoutReadCheck' | 'readPlanBoard'> | null;
  lookupWhy?: ((request: { target: string; cwd: string }) => Promise<WhyLookup>) | null;
  secrets?: Pick<SecretsBroker, 'needWithin' | 'envFor'> | null;
  races?: Pick<RaceWiring, 'status' | 'judge' | 'contestantDiffText'> | null;
  startRace?: RaceLauncher['start'] | null;
  wargames?: Pick<WargamesRunner, 'statusFrame' | 'historyFrame' | 'abortMatch' | 'isWargamesSession'> | null;
  startWargames?: WargamesLauncher['start'] | null;
  startBranch?: BranchWiring['spawn'] | null;
  reviewComments?: Pick<ReviewPort, 'read' | 'reply' | 'resolve'> | null;
  repoClones?: Pick<GitWorkspaceInstance, 'originUrl' | 'cloneRepository'> | null;
  wakesFilePath?: string | null;
  memoryFilePath?: string | null;
  fileClaims?: Pick<FileClaims, 'handle'> | null;
  sessionPreviews?: Pick<SessionPreviews, 'handle'> | null;
  sessionDisplays?: Pick<SessionDisplays, 'handle'> | null;
  verification?: Pick<VerificationWiring, 'checkNow'> | null;
  codemap?: Pick<CodemapService, 'handle' | 'listedRepos' | 'mapBoardIdOfRepo'> | null;
  boardAsks?: Pick<BoardAsks, 'ask'> | null;
  budgetHoldReason?: () => string | null;
  readBudgetHoldReason?: () => Promise<string | null>;
  logger?: Pick<Console, 'warn'>;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  now?: () => number;
}

interface ChannelLink {
  parent: Session;
  child: Session;
  lastChildMessage: string | null;
  waitingStopNoteText: string | null;
  stateOnlyStopNoteText: string | null;
  hasParentRead: boolean;
  pendingWakeSides: Set<ChannelSide>;
  retryTimersBySide: Map<ChannelSide, TimerHandle>;
  stopWatchingChild: () => void;
}

type AgentVerbHandlers = { readonly [V in AgentApiVerb]: (session: Session, request: AgentRequestOf<V>) => AgentReplyOf<V> | Promise<AgentReplyOf<V>> };

interface AgentApiCollections {
  channelsByChildId: Map<string, AgentChannel>;
  linksByChildId: Map<string, ChannelLink>;
  parentsWithChannelCleanup: WeakSet<Session>;
  sessionsWithOperatorWatch: WeakSet<Session>;
  lastOperatorInputAtBySession: WeakMap<Session, number>;
  childIdsToDiscard: Set<string>;
  endCauseByChildId: Map<string, ChildEndCause>;
}

type AgentApiRuntime = Required<AgentApiWiringOptions> & AgentApiCollections;

export { AGENT_LANE_TAG };
export type { AgentApiRuntime, AgentApiWiringOptions, AgentVerbHandlers, ChannelLink };
