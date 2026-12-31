import type { StoredOutputContract, StoredSpawnedChild } from '../../shared/contracts/spawned-children.ts';
import type { ProjectEntry } from '../config-store.ts';
import type { ChildEndCause } from '../core/agent-api-core.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import { hasWakingUnread } from '../core/child-channel-core.ts';
import type { AgentApiCollections, AgentApiWiringOptions } from './agent-api-context.ts';
import { isHomeParent } from './home-parent.ts';
import type { ChildParent } from './home-parent.ts';
import { createSpawnedChildFiles } from './spawned-child-files.ts';

interface SpawnedChildFacts extends Pick<StoredSpawnedChild, 'agentId' | 'agentDepth' | 'brief' | 'doneMeans' | 'outputContract' | 'usesBrowserExtension' | 'isHomeEgress'> {
  project: ProjectEntry;
}

type KeptFacts = Pick<StoredSpawnedChild, 'reportPhase' | 'toldWaitCause'>;

interface RecordedChild {
  facts: SpawnedChildFacts;
  parent: ChildParent;
  phase: 'starting' | 'started';
  ending: StoredSpawnedChild['ending'];
  hadWorktree: boolean;
  kept: KeptFacts;
}

type RecordOptions = Pick<AgentApiCollections, 'channelsByChildId' | 'childIdsToDiscard' | 'linksByChildId'> & Pick<Required<AgentApiWiringOptions>, 'spawnedChildRecord' | 'logger'>;

function storedMailboxOf({ unread, nextSeq, droppedCount }: AgentChannel['toParent']): StoredSpawnedChild['toParent'] {
  return { unread: [...unread], nextSeq, droppedCount };
}

function storedChildOf({ facts, parent, ending, hadWorktree, kept }: RecordedChild, { childId, toParent, toChild }: AgentChannel, reportPhase: StoredSpawnedChild['reportPhase']): StoredSpawnedChild {
  return {
    ...facts,
    project: { ...facts.project, id: childId },
    parentId: parent.id,
    hadWorktree,
    ending,
    reportPhase,
    toldWaitCause: kept.toldWaitCause,
    toParent: storedMailboxOf(toParent),
    toChild: storedMailboxOf(toChild),
    ...(isHomeParent(parent) ? { heldFor: parent.heldFor() } : {}),
  };
}

function isOverAndRead({ ending, parent }: RecordedChild, channel: AgentChannel | undefined): boolean {
  const isAllNewsRead = (channel?.toParent.unread.length ?? 0) === 0;
  const isClosedWithQuietNews = ending?.cause === 'parent-closed' && channel !== undefined && !hasWakingUnread(channel.toParent);
  return ending?.isSettled === true && (isAllNewsRead || isClosedWithQuietNews) && !isHomeParent(parent);
}

function isWaitingToStart(recorded: RecordedChild | undefined): boolean {
  return recorded !== undefined && recorded.ending === null && recorded.kept.toldWaitCause !== undefined;
}

function idsWaitingUnder(recordedByChildId: ReadonlyMap<string, RecordedChild>, parentId: string): string[] {
  return [...recordedByChildId].filter(([, recorded]) => recorded.parent.id === parentId && isWaitingToStart(recorded)).map(([childId]) => childId);
}

function recordedFactsFrom(recordedByChildId: ReadonlyMap<string, RecordedChild>) {
  return {
    hasEnded: (childId: string): boolean => recordedByChildId.get(childId)?.ending !== null,
    isStarting: (childId: string): boolean => recordedByChildId.get(childId)?.phase === 'starting',
    isWaiting: (childId: string): boolean => isWaitingToStart(recordedByChildId.get(childId)),
    projectOf: (childId: string): ProjectEntry | null => recordedByChildId.get(childId)?.facts.project ?? null,
    outputContractOf: (childId: string): StoredOutputContract | null => recordedByChildId.get(childId)?.facts.outputContract ?? null,
  };
}

function createSpawnedChildRecord({ channelsByChildId, childIdsToDiscard, linksByChildId, spawnedChildRecord, logger }: RecordOptions) {
  const recordedByChildId = new Map<string, RecordedChild>();
  const unfinishedSettles = new Set<Promise<void>>();
  const files = spawnedChildRecord ? createSpawnedChildFiles({ ...spawnedChildRecord, snapshotOf, logger }) : null;

  function snapshotOf(childId: string): StoredSpawnedChild | null {
    const recorded = recordedByChildId.get(childId);
    const channel = channelsByChildId.get(childId);
    return recorded === undefined || channel === undefined ? null : storedChildOf(recorded, channel, linksByChildId.get(childId)?.reportPhase ?? recorded.kept.reportPhase);
  }

  function save(childId: string): void {
    if (recordedByChildId.get(childId)?.phase === 'started') files?.save(childId);
  }

  function open(facts: SpawnedChildFacts, parent: ChildParent, { reportPhase, toldWaitCause }: KeptFacts = { reportPhase: 'open' }): void {
    recordedByChildId.set(facts.project.id, { facts, parent, phase: 'starting', ending: null, hadWorktree: false, kept: { reportPhase, toldWaitCause } });
  }

  function drop(childId: string): void {
    if (recordedByChildId.delete(childId)) files?.save(childId);
  }

  function dropChannel(childId: string): void {
    channelsByChildId.delete(childId);
    drop(childId);
  }

  function noteStarted(childId: string, hadWorktree: boolean): void {
    const recorded = recordedByChildId.get(childId);
    if (recorded?.phase !== 'starting') return;
    Object.assign(recorded, { phase: 'started', hadWorktree });
    save(childId);
  }

  function storeChannel(channel: AgentChannel): void {
    channelsByChildId.set(channel.childId, channel);
    noteChannelChanged(channel.childId);
  }

  function noteChannelChanged(childId: string): void {
    const recorded = recordedByChildId.get(childId);
    if (recorded === undefined) return;
    const storeChange = isOverAndRead(recorded, channelsByChildId.get(childId)) ? drop : save;
    storeChange(childId);
  }

  function noteEnding(childId: string, ending: NonNullable<StoredSpawnedChild['ending']>): void {
    const recorded = recordedByChildId.get(childId);
    if (recorded === undefined || (recorded.ending?.isSettled && !ending.isSettled)) return;
    recorded.ending = childIdsToDiscard.has(childId) ? { ...ending, isDiscardRequested: true } : ending;
    noteChannelChanged(childId);
  }

  function trackEnding(childId: string, cause: ChildEndCause, settled: Promise<void>): void {
    noteEnding(childId, { cause, isSettled: false });
    const finished = settled.then(() => noteEnding(childId, { cause, isSettled: true })).finally(() => { unfinishedSettles.delete(finished); });
    unfinishedSettles.add(finished);
  }

  async function settle(): Promise<void> {
    await Promise.all(unfinishedSettles);
    await files?.settle();
  }

  function saveField(childId: string, field: string, value: unknown): void {
    const recorded = recordedByChildId.get(childId);
    if (recorded === undefined) return;
    recorded.facts = { ...recorded.facts, project: { ...recorded.facts.project, [field]: value } };
    save(childId);
  }

  return {
    dropChannel, noteEnding, noteStarted, open, save, saveField, settle, storeChannel, trackEnding,
    ...recordedFactsFrom(recordedByChildId),
    waitingUnder: (parentId: string): StoredSpawnedChild[] => idsWaitingUnder(recordedByChildId, parentId).map(snapshotOf).filter((stored) => stored !== null),
    forgetStored: (childId: string): void => files?.save(childId),
    saveProblemOf: async (childId: string): Promise<string | null> => files?.saveProblemOf(childId) ?? null,
    load: (): StoredSpawnedChild[] => files?.load() ?? [],
  };
}

type SpawnedChildRecord = ReturnType<typeof createSpawnedChildRecord>;

export { createSpawnedChildRecord, storedMailboxOf };
export type { SpawnedChildFacts, SpawnedChildRecord };
