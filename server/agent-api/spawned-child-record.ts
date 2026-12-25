import type { StoredSpawnedChild } from '../../shared/contracts/spawned-children.ts';
import type { ProjectEntry } from '../config-store.ts';
import type { ChildEndCause } from '../core/agent-api-core.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import type { AgentApiCollections, AgentApiWiringOptions } from './agent-api-context.ts';
import { isHomeParent } from './home-parent.ts';
import type { ChildParent } from './home-parent.ts';
import { createSpawnedChildFiles } from './spawned-child-files.ts';

interface SpawnedChildFacts extends Pick<StoredSpawnedChild, 'agentId' | 'agentDepth' | 'brief' | 'doneMeans' | 'usesBrowserExtension'> {
  project: ProjectEntry;
}

interface RecordedChild {
  facts: SpawnedChildFacts;
  parent: ChildParent;
  phase: 'starting' | 'started';
  ending: StoredSpawnedChild['ending'];
  hadWorktree: boolean;
}

type RecordOptions = Pick<AgentApiCollections, 'channelsByChildId' | 'linksByChildId'> & Pick<Required<AgentApiWiringOptions>, 'spawnedChildRecord' | 'logger'>;

function storedMailboxOf({ unread, nextSeq, droppedCount }: AgentChannel['toParent']): StoredSpawnedChild['toParent'] {
  return { unread: [...unread], nextSeq, droppedCount };
}

function storedChildOf({ facts, parent, ending, hadWorktree }: RecordedChild, { childId, toParent, toChild }: AgentChannel, reportPhase: StoredSpawnedChild['reportPhase']): StoredSpawnedChild {
  return {
    ...facts,
    project: { ...facts.project, id: childId },
    parentId: parent.id,
    hadWorktree,
    ending,
    reportPhase,
    toParent: storedMailboxOf(toParent),
    toChild: storedMailboxOf(toChild),
    ...(isHomeParent(parent) ? { heldFor: parent.heldFor() } : {}),
  };
}

function createSpawnedChildRecord({ channelsByChildId, linksByChildId, spawnedChildRecord, logger }: RecordOptions) {
  const recordedByChildId = new Map<string, RecordedChild>();
  const unfinishedSettles = new Set<Promise<void>>();
  const files = spawnedChildRecord ? createSpawnedChildFiles({ ...spawnedChildRecord, snapshotOf, logger }) : null;

  function snapshotOf(childId: string): StoredSpawnedChild | null {
    const recorded = recordedByChildId.get(childId);
    const channel = channelsByChildId.get(childId);
    return recorded === undefined || channel === undefined ? null : storedChildOf(recorded, channel, linksByChildId.get(childId)?.reportPhase ?? 'open');
  }

  function save(childId: string): void {
    const recorded = recordedByChildId.get(childId);
    if (recorded !== undefined && recorded.phase !== 'starting') files?.save(childId);
  }

  function open(facts: SpawnedChildFacts, parent: ChildParent): void {
    recordedByChildId.set(facts.project.id, { facts, parent, phase: 'starting', ending: null, hadWorktree: false });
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
    const isAllNewsRead = (channelsByChildId.get(childId)?.toParent.unread.length ?? 0) === 0;
    if (recorded.ending?.isSettled && isAllNewsRead && !isHomeParent(recorded.parent)) {
      drop(childId);
      return;
    }
    save(childId);
  }

  function noteEnding(childId: string, ending: NonNullable<StoredSpawnedChild['ending']>): void {
    const recorded = recordedByChildId.get(childId);
    if (recorded === undefined) return;
    recorded.ending = ending;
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
    forgetStored: (childId: string): void => files?.save(childId),
    saved: async (childId: string): Promise<void> => files?.saved(childId),
    load: (): StoredSpawnedChild[] => files?.load() ?? [],
    projectOf: (childId: string): ProjectEntry | null => recordedByChildId.get(childId)?.facts.project ?? null,
  };
}

type SpawnedChildRecord = ReturnType<typeof createSpawnedChildRecord>;

export { createSpawnedChildRecord };
export type { SpawnedChildFacts, SpawnedChildRecord };
