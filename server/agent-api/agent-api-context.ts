import type { Session } from '../../session/sessions.ts';
import type { AgentApiVerb, AgentPacksRequest, AgentSettingsReply, AgentSettingsRequest } from '../../shared/contracts/session.ts';
import type { MyPrsSnapshot } from '../../shared/contracts/my-prs.ts';
import type { GlimmervoidConfig, ProjectEntry } from '../config-store.ts';
import type { ControlMessageRecord } from '../core/control-replay-core.ts';
import type { AgentReplyOf, AgentRequestOf, ChildEndCause } from '../core/agent-api-core.ts';
import type { AccountReadings } from '../core/account-limits-core.ts';
import type { AgentChannel, ChannelSide, ChildDoneStatus, ChildReportPhase } from '../core/child-channel-core.ts';
import type { Mailbox } from '../core/mailbox-core.ts';
import type { RecordLane, SpawnGate } from '../lanes/ephemeral-session.ts';
import type { SessionSpawnOverrides } from '../session/session-factory.ts';
import type { SessionDocsPort } from '../session/session-docs-wiring.ts';
import type { MemoryAdmission } from '../spawn-gate.ts';
import type { WhiteboardPort } from '../whiteboard/whiteboard-wiring.ts';
import type { SecretsBroker } from '../secrets/secrets-broker.ts';
import type { WhyLookup } from '../why-lookup.ts';
import type { ReviewPort } from '../review/review-wiring.ts';
import type { GitWorkspaceInstance } from '../git/git-workspace.ts';
import type { GitWorkspace } from '../../session/worktree/worktree-lifecycle-context.ts';
import type { FileClaims } from '../file-claims.ts';
import type { VerificationRun } from '../../shared/contracts/verification.ts';
import type { VerificationWiring } from '../verification/verification-wiring.ts';
import type { SessionDisplays } from '../session/session-displays.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import type { MachineChildFrame } from '../../shared/contracts/machines.ts';
import type { LinkedHomeKind } from '../../shared/contracts/spawned-children.ts';
import type { ChildMachines } from '../machines/child-machines.ts';
import type { LinkedHome } from '../machines/linked-home-requests.ts';
import type { SharedEgressAuthority } from '../sandbox/remote-egress-bridge.ts';
import type { RemoteEgressGateway } from '../sandbox/remote-egress-gateway.ts';
import type { ChildParent } from './home-parent.ts';
import type { SpawnedChildRecord } from './spawned-child-record.ts';
import type { WakeSourcePort } from '../wakes/wake-wiring.ts';

const AGENT_LANE_TAG = 'agent-spawn';

type MakeSession = (
  project: ProjectEntry,
  config: GlimmervoidConfig,
  overrides?: SessionSpawnOverrides,
) => Session;

interface AgentOperatorStatePort {
  readAccounts(): AccountReadings;
  myPrsStatus(): MyPrsSnapshot | null;
  readSettings(request: AgentSettingsRequest): AgentSettingsReply;
  readPacks(request: AgentPacksRequest): Promise<{ text: string; hasProblem: boolean }>;
  previewPackPage(packDir: string): Promise<{ ok: true; pagePath: string; url: string } | { ok: false; error: string }>;
}

interface AgentApiWiringOptions {
  config: GlimmervoidConfig;
  agentSessions: Map<string, Session>;
  findSessionById?: (sessionId: string) => Session | null;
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
  reviewComments?: Pick<ReviewPort, 'read' | 'reply' | 'resolve'> | null;
  repoClones?: (Pick<GitWorkspaceInstance, 'originUrl' | 'cloneRepository'> & Partial<Pick<GitWorkspaceInstance, 'hydrateFullHistory'>>) | null;
  sessionWorktrees?: Pick<GitWorkspaceInstance, 'describeWorkspaceMemberWork' | 'discard' | 'hasUnmergedWork' | 'listOwnedPaths'> | null;
  spawnGitWorkspace?: GitWorkspace | null;
  wakesFilePath?: string | null;
  wakeSources?: WakeSourcePort | null;
  memoryFilePath?: string | null;
  peerInboxFiles?: { folderPath: string; configPath: string } | null;
  spawnedChildRecord?: { folderPath: string; configPath: string } | null;
  placementRecord?: { filePath: string; configPath: string } | null;
  tracesDirectory?: string | null;
  fileClaims?: Pick<FileClaims, 'handle'> | null;
  sessionDisplays?: Pick<SessionDisplays, 'handle'> | null;
  verification?: Pick<VerificationWiring, 'checkNow' | 'latestRun' | 'isSessionSandboxOn'> | null;
  machines?: ChildMachines | null;
  remoteEgress?: Pick<RemoteEgressGateway, 'issueGrant' | 'revokeByChild' | 'revokeByMachine'> | null;
  egressBaseUrl?: (() => string | null) | null;
  sharedEgressAuthority?: SharedEgressAuthority | null;
  linkedHomes?: LinkedHomes;
  budgetHoldReason?: () => string | null;
  readBudgetHoldReason?: () => Promise<string | null>;
  logger?: Pick<Console, 'warn'>;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
  now?: () => number;
}

interface LinkedHomes {
  send: (home: LinkedHome, frame: MachineChildFrame) => void;
  isTrusted: (deviceId: string, linkKind?: LinkedHomeKind) => boolean;
}

const NO_LINKED_HOMES: LinkedHomes = Object.freeze({ send: () => {}, isTrusted: () => false });

interface WakeLink {
  parent: ChildParent;
  child: Session | null;
  pendingWakeSides: Set<ChannelSide>;
  retryTimersBySide: Map<ChannelSide, TimerHandle>;
  stopWatchingChild: () => void;
}

interface PlacedLink extends WakeLink {
  readonly name: string;
  onRead: () => void;
}

interface ChannelLink extends WakeLink {
  child: Session;
  lastChildMessage: string | null;
  waitingStopNoteText: string | null;
  stateOnlyStopNoteText: string | null;
  hasRequestedDone: boolean;
  hasPendingWake: () => boolean;
  worktreeOwnership: 'own' | 'none';
  reportPhase: ChildReportPhase;
  staleDoneRun: VerificationRun | null;
  endedDoneStatus: ChildDoneStatus | null;
}

type StoredMailboxes = Partial<Pick<AgentChannel, 'toParent' | 'toChild'>>;

interface ChildChannelOptions {
  hasRequestedDone?: boolean;
  reportPhase?: ChildReportPhase;
  mailboxes?: StoredMailboxes;
}

type AgentVerbHandlers = { readonly [V in AgentApiVerb]: (session: Session, request: AgentRequestOf<V>) => AgentReplyOf<V> | Promise<AgentReplyOf<V>> };

interface AgentApiCollections {
  channelsByChildId: Map<string, AgentChannel>;
  peerInboxes: Map<string, Mailbox>;
  linksByChildId: Map<string, ChannelLink>;
  placedLinksByChildId: Map<string, PlacedLink>;
  parentsWithChannelCleanup: WeakSet<ChildParent>;
  sessionsWithOperatorWatch: WeakSet<Session>;
  lastOperatorInputAtBySession: WeakMap<Session, number>;
  childIdsToDiscard: Set<string>;
  endCauseByChildId: Map<string, ChildEndCause>;
}

type AgentApiRuntime = Required<Omit<AgentApiWiringOptions, 'wakeSources'>> & AgentApiCollections & { childRecord: SpawnedChildRecord };

export { AGENT_LANE_TAG, NO_LINKED_HOMES };
export type { AgentApiCollections, AgentApiRuntime, AgentApiWiringOptions, AgentVerbHandlers, ChannelLink, ChildChannelOptions, PlacedLink, StoredMailboxes, WakeLink };
