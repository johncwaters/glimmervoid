import type { Session } from '../session/sessions.ts';
import type { AgentApiVerb, SessionCommand } from '../shared/contracts/session.ts';
import { checkAgentReply, describeRoleRefusal, parseAgentVerb } from './core/agent-api-core.ts';
import type { AgentRefusalReply, AgentReplyOf, AgentRequestOf, ChildEndCause } from './core/agent-api-core.ts';
import type { AgentChannel } from './core/child-channel-core.ts';
import type { Mailbox } from './core/mailbox-core.ts';
import { deliveredValueMasker, maskSecretStrings } from '../shared/secret-patterns.ts';
import { DEFAULT_TIMER_FNS } from '../shared/timer-deps.ts';
import { NO_LINKED_HOMES } from './agent-api/agent-api-context.ts';
import type { AgentApiCollections, AgentApiRuntime, AgentApiWiringOptions, AgentVerbHandlers, ChannelLink, PlacedLink } from './agent-api/agent-api-context.ts';
import { createChildChannels, type InTurnNoticeOrigin } from './agent-api/child-channels.ts';
import { createAgentSpawner } from './agent-api/agent-spawn.ts';
import { createChildAttacher } from './agent-api/child-attachment.ts';
import { createSpawnedChildRecord } from './agent-api/spawned-child-record.ts';
import type { SpawnedChildRecord } from './agent-api/spawned-child-record.ts';
import { createSpawnedChildRestore } from './agent-api/spawned-child-restore.ts';
import { createCheckoutResolver } from './agent-api/checkout-resolution.ts';
import { createChildRequests } from './agent-api/child-requests.ts';
import { createHomeChildren } from './agent-api/home-children.ts';
import type { HomeChildren } from './agent-api/home-children.ts';
import { createPeerMessages } from './agent-api/peer-messages.ts';
import { createPlacedChildren } from './agent-api/placed-children.ts';
import type { PlacedChildren } from './agent-api/placed-children.ts';
import { createAgentVerbHandlers } from './agent-api/agent-verbs.ts';
import { createWakeWiring } from './wakes/wake-wiring.ts';
import type { WakeWiring } from './wakes/wake-wiring.ts';
import { createMemoryStore } from './memory-store.ts';
import type { MemoryEntry } from '../shared/contracts/memory.ts';
import { readAgentRules } from './core/memory-core.ts';
import { clock } from '../shared/clock.ts';

interface AgentWireReply {
  status: number;
  body: Record<string, unknown>;
}

function maskedAgentPayload(payload: Record<string, unknown>, deliveredValues: readonly string[]): Record<string, unknown> {
  const maskText = deliveredValueMasker(deliveredValues);
  return Object.fromEntries(Object.entries(payload).map(([key, item]) => [key, maskSecretStrings(item, deliveredValues, maskText)]));
}

interface AgentApiPort {
  handle(session: Session, verb: string, payload: Record<string, unknown>): Promise<AgentWireReply>;
  refuseRole(session: Session, verb: AgentApiVerb | SessionCommand): AgentRefusalReply | null;
  markChildWorktreeDiscard(childId: string): void;
  watchSessionWakes(session: Session): void;
  tellParent(childId: string, text: string): boolean;
  takeInTurnNotice(sessionId: string, origin: InTurnNoticeOrigin): string | null;
  sessionWakes: Pick<WakeWiring, 'pendingWakesBySession' | 'cancelForOperator' | 'scheduleAtLimitReset' | 'alarms' | 'onAlarm' | 'onAlarmsMayHaveChanged' | 'noteBudgetHoldReleased'>;
  operatorRules(): string[];
  memoryEntriesOf(projectPath: string): Promise<MemoryEntry[]>;
}

interface AgentApi extends AgentApiPort {
  readonly homeChildren: HomeChildren;
  readonly placedChildren: Pick<PlacedChildren, 'adoptStoredPlacements' | 'savedPlacementsSettled'>;
  readonly spawnedChildren: Pick<SpawnedChildRecord, 'projectOf' | 'saveField' | 'settle'> & ReturnType<typeof createSpawnedChildRestore>;
}

function liveSessionLookup(findSessionById: ((sessionId: string) => Session | null) | undefined, listAllSessions: () => Session[]): (sessionId: string) => Session | null {
  return (sessionId) => {
    const session = findSessionById ? findSessionById(sessionId) : listAllSessions().find((candidate) => candidate.id === sessionId) ?? null;
    return session && !session._destroyed ? session : null;
  };
}

const DEFAULT_RUNTIME_OPTIONALS = Object.freeze({
  recordLane: null,
  memoryAdmission: null,
  operatorState: null,
  whiteboards: null,
  lookupWhy: null,
  secrets: null,
  reviewComments: null,
  repoClones: null,
  sessionWorktrees: null,
  spawnGitWorkspace: null,
  wakesFilePath: null,
  placementRecord: null,
  spawnedChildRecord: null,
  tracesDirectory: null,
  memoryFilePath: null,
  peerInboxFiles: null,
  fileClaims: null,
  sessionDisplays: null,
  verification: null,
  machines: null,
  remoteEgress: null,
  egressBaseUrl: null,
  sharedEgressAuthority: null,
  linkedHomes: NO_LINKED_HOMES,
  budgetHoldReason: () => null,
  logger: console,
  setTimeoutFn: DEFAULT_TIMER_FNS.setTimeoutFn,
  clearTimeoutFn: DEFAULT_TIMER_FNS.clearTimeoutFn,
  now: clock.nowMs,
});

function definedOptions(options: AgentApiWiringOptions): Partial<AgentApiWiringOptions> {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as Partial<AgentApiWiringOptions>;
}

function buildAgentApiRuntime(options: AgentApiWiringOptions, collections: AgentApiCollections): AgentApiRuntime {
  const merged = { ...DEFAULT_RUNTIME_OPTIONALS, ...definedOptions(options) } as Omit<AgentApiRuntime, keyof AgentApiCollections | 'childRecord' | 'findSessionById' | 'readBudgetHoldReason'>;
  const readBudgetHoldReason = options.readBudgetHoldReason ?? (async () => merged.budgetHoldReason());
  return {
    ...merged,
    findSessionById: liveSessionLookup(options.findSessionById, options.listAllSessions),
    readBudgetHoldReason,
    ...collections,
    childRecord: createSpawnedChildRecord({ ...collections, spawnedChildRecord: merged.spawnedChildRecord, logger: merged.logger }),
  };
}

function createAgentApiWiring(options: AgentApiWiringOptions): AgentApi {
  const collections: AgentApiCollections = {
    channelsByChildId: new Map<string, AgentChannel>(),
    peerInboxes: new Map<string, Mailbox>(),
    linksByChildId: new Map<string, ChannelLink>(),
    placedLinksByChildId: new Map<string, PlacedLink>(),
    parentsWithChannelCleanup: new WeakSet(),
    sessionsWithOperatorWatch: new WeakSet<Session>(),
    lastOperatorInputAtBySession: new WeakMap<Session, number>(),
    childIdsToDiscard: new Set<string>(),
    endCauseByChildId: new Map<string, ChildEndCause>(),
  };
  const runtime = buildAgentApiRuntime(options, collections);
  const { config, childIdsToDiscard, wakesFilePath, memoryFilePath, findSessionById: findLiveSession, spawnGate, budgetHoldReason, broadcastControl, setTimeoutFn, clearTimeoutFn, now, logger } = runtime;
  const { wakeSources } = options;
  const channels = createChildChannels(runtime, (childId) => wakes.hasPendingWake(childId));
  const wakes = createWakeWiring({
    filePath: wakesFilePath, findLiveSession, wakeLines: channels, wakeSources, spawnGate, budgetHoldReason,
    onSessionWakesChange: (sessionId, sessionWakes) => broadcastControl({ type: 'session-wakes', id: sessionId, wakes: sessionWakes }),
    setTimeoutFn,
    clearTimeoutFn,
    now,
    logger,
  });
  void wakes.start();
  const memory = createMemoryStore({ filePath: memoryFilePath, logger });
  const attachmentFor = createChildAttacher(runtime, channels);
  const spawner = createAgentSpawner(runtime, attachmentFor);
  const childRequests = createChildRequests(runtime, channels);
  const checkoutResolver = createCheckoutResolver(runtime);
  const placedChildren = createPlacedChildren(runtime, channels, spawner);
  const homeChildren = createHomeChildren(runtime, channels, spawner, childRequests, checkoutResolver);
  const peers = createPeerMessages(runtime, channels);
  const { handlers, roleFactsOf } = createAgentVerbHandlers(runtime, channels, spawner, childRequests, placedChildren, checkoutResolver, { wakes, memory, peers });

  function dispatch<V extends AgentApiVerb>(session: Session, verb: V, request: AgentRequestOf<V>): AgentReplyOf<V> | Promise<AgentReplyOf<V>> {
    const handler: AgentVerbHandlers[V] = handlers[verb];
    return handler(session, request);
  }

  async function handle(session: Session, verb: string, payload: Record<string, unknown>): Promise<AgentWireReply> {
    const deliveredValues = session.deliveredSecretValues();
    const maskedPayload = deliveredValues.length === 0 ? payload : maskedAgentPayload(payload, deliveredValues);
    const parsed = parseAgentVerb(verb, maskedPayload);
    if (!parsed.ok) return { status: parsed.status, body: { ok: false, error: parsed.error } };
    const roleRefusal = describeRoleRefusal(parsed.verb, roleFactsOf(session));
    if (roleRefusal) return roleRefusal;
    session.noteCommandRan(parsed.verb === 'whiteboard' && maskedPayload.sub === 'show' ? 'show' : parsed.verb);
    const checked = checkAgentReply(parsed.verb, await dispatch(session, parsed.verb, parsed.request));
    if (!checked.ok) logger.warn(`[agent-api] ${parsed.verb} reply broke its contract: ${checked.issue}`);
    return checked.reply;
  }

  function markChildWorktreeDiscard(childId: string): void {
    childIdsToDiscard.add(childId);
  }

  function refuseRole(session: Session, verb: AgentApiVerb | SessionCommand): AgentRefusalReply | null {
    return describeRoleRefusal(verb, roleFactsOf(session));
  }

  return { handle, homeChildren, placedChildren, spawnedChildren: { ...runtime.childRecord, ...createSpawnedChildRestore(runtime, channels, attachmentFor, homeChildren) }, memoryEntriesOf: memory.entriesOf, refuseRole, markChildWorktreeDiscard, watchSessionWakes: (session) => { wakes.watchSession(session); peers.watchSession(session); }, tellParent: channels.tellParent, takeInTurnNotice: (sessionId, origin) => [channels.takeInTurnNotice(sessionId, origin), peers.takeInTurnNotice(sessionId, origin)].filter((notice) => notice !== null).join('\n') || null, sessionWakes: { ...wakes, noteBudgetHoldReleased: () => { wakes.noteBudgetHoldReleased(); channels.noteBudgetHoldReleased(); } }, operatorRules: () => readAgentRules(config.agentRules) };
}

export { createAgentApiWiring };
export type { AgentApi, AgentApiPort };
