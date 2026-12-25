import { isKnownAgentId } from '../../session/adapters/index.ts';
import type { Session } from '../../session/sessions.ts';
import type { StoredHeldFor, StoredSpawnedChild } from '../../shared/contracts/spawned-children.ts';
import { clock } from '../../shared/clock.ts';
import { errorMessage } from '../../shared/text.ts';
import { STATES } from '../../shared/states.ts';
import type { RestoredSpawnedChildren } from '../session/core/session-registry-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { isUnfinished } from './child-attachment.ts';
import type { AttachmentFor } from './child-attachment.ts';
import type { ChildChannels } from './child-channels.ts';
import type { HomeChildren } from './home-children.ts';
import type { ChildParent } from './home-parent.ts';

const ENDED_CHILD = Object.freeze({ state: STATES.DONE, _destroyed: true });

type ReopenedChild = { session: Session; finishEnding: (() => void) | null };

function withUnusedSeqs({ toParent, ...stored }: StoredSpawnedChild): StoredSpawnedChild {
  return { ...stored, toParent: { ...toParent, nextSeq: Math.max(toParent.nextSeq, clock.nowMs()) } };
}

function createChildReopening({ childRecord }: AgentApiRuntime, channels: ChildChannels, attachmentFor: AttachmentFor) {
  function openWithoutSession(parent: ChildParent, stored: StoredSpawnedChild): void {
    const { project: { id, name }, toParent, toChild } = stored;
    childRecord.open(stored, parent);
    channels.openPlacedChannel(parent, id, name, ENDED_CHILD, () => {}, { toParent, toChild });
  }

  function reopenWithSession(parent: ChildParent, stored: StoredSpawnedChild): ReopenedChild {
    const { ending } = stored;
    const attachment = attachmentFor(parent, stored, stored);
    parent.beginAgentSpawn();
    parent.finishAgentSpawn();
    try {
      const session = attachment.open();
      attachment.noteStarted();
      return { session, finishEnding: ending && (() => attachment.finishEnding(ending.cause)) };
    } catch (error) {
      parent.noteAgentChildExit();
      throw error;
    }
  }

  function reopenUnder(parent: ChildParent, stored: StoredSpawnedChild): ReopenedChild | null {
    if (!stored.ending?.isSettled) return reopenWithSession(parent, stored);
    openWithoutSession(parent, stored);
    childRecord.noteEnding(stored.project.id, stored.ending);
    return null;
  }

  return { openWithoutSession, reopenUnder };
}

type ChildReopening = ReturnType<typeof createChildReopening>;

function createHomeChildReopening({ config }: AgentApiRuntime, { tellParent }: ChildChannels, { openWithoutSession, reopenUnder }: ChildReopening, { rehold, stopHolding }: HomeChildren) {
  function openWaiting(parent: ChildParent, stored: StoredSpawnedChild, waitReason: string): void {
    const { id, name } = stored.project;
    openWithoutSession(parent, stored);
    tellParent(id, `${name} did not start again after Glimmervoid restarted: ${waitReason}. Its conversation and its work are kept there, and it starts again with Glimmervoid once that is fixed; you can also close it and spawn a replacement`);
  }

  function tellParentOfStoppedWork({ project: { id, name, resumeSessionId } }: StoredSpawnedChild): void {
    const nextStep = resumeSessionId ? 'send it a message to start it again' : 'close it and spawn a replacement';
    tellParent(id, `${name} was cut off by a restart of Glimmervoid and stays stopped, because auto-resume is off there. Its work is kept: ${nextStep}`);
  }

  function reopenForHome(stored: StoredSpawnedChild, heldFor: StoredHeldFor, waitReason: string | null): ReopenedChild | null {
    const heldPhase = waitReason === null ? 'held' : 'waiting';
    const parent = rehold(stored, heldFor, stored.ending?.isSettled ? 'ended' : heldPhase);
    try {
      if (waitReason !== null) {
        openWaiting(parent, stored, waitReason);
        return null;
      }
      const reopened = reopenUnder(parent, stored);
      if (reopened?.finishEnding === null && config.autoResume === false && isUnfinished(stored)) tellParentOfStoppedWork(stored);
      return reopened;
    } catch (error) {
      stopHolding(stored.project.id);
      throw error;
    }
  }

  return { reopenForHome };
}

function createSpawnedChildRestore(runtime: AgentApiRuntime, channels: ChildChannels, attachmentFor: AttachmentFor, homeChildren: HomeChildren) {
  const { childRecord, linkedHomes, listAllSessions, logger } = runtime;
  const reopening = createChildReopening(runtime, channels, attachmentFor);
  const { reopenForHome } = createHomeChildReopening(runtime, channels, reopening, homeChildren);
  const unrestoredIds = new Set<string>();

  function reasonToWait({ agentId, ending, heldFor }: StoredSpawnedChild): string | null {
    if (ending?.isSettled) return null;
    if (heldFor !== undefined && !linkedHomes.isTrusted(heldFor.deviceId)) return 'the machine that started it is no longer paired';
    return isKnownAgentId(agentId) ? null : `its agent ${agentId} is not installed`;
  }

  function restoreChild(stored: StoredSpawnedChild, parentById: ReadonlyMap<string, ChildParent>): ReopenedChild | null {
    const { project: { id, name }, parentId, heldFor } = stored;
    const parent = parentById.get(parentId);
    if (heldFor === undefined && parent === undefined) {
      logger.warn(`[spawned-children] ${name} does not come back: the session that started it is gone`);
      childRecord.forgetStored(id);
      return null;
    }
    const waitReason = reasonToWait(stored);
    if (waitReason !== null) {
      unrestoredIds.add(id);
      logger.warn(`[spawned-children] ${name} does not come back: ${waitReason}`);
    }
    if (heldFor !== undefined) return reopenForHome(withUnusedSeqs(stored), heldFor, waitReason);
    return parent === undefined || waitReason !== null ? null : reopening.reopenUnder(parent, stored);
  }

  function wakeBothSides(childIds: readonly string[]): void {
    for (const childId of childIds) {
      channels.wakeRecipient(childId, 'toParent');
      channels.wakeRecipient(childId, 'toChild');
    }
  }

  function restore(): RestoredSpawnedChildren<Session> {
    const parentById = new Map<string, ChildParent>(listAllSessions().map((session) => [session.id, session]));
    const sessionsById = new Map<string, Session>();
    const projects: RestoredSpawnedChildren<Session>['projects'] = [];
    const childIds: string[] = [];
    const finishEndings: (() => void)[] = [];
    for (const stored of childRecord.load()) {
      const { project, agentId, parentId } = stored;
      try {
        const reopened = restoreChild(stored, parentById);
        if (reopened) {
          const { session, finishEnding } = reopened;
          sessionsById.set(project.id, session);
          projects.push({ ...project, agent: agentId, canRestartFromBrief: isUnfinished(stored), ...(finishEnding ? { wasActive: false } : {}) });
          if (finishEnding) finishEndings.push(finishEnding);
        }
        childIds.push(project.id);
        channels.syncUnreadFlag(project.id);
        channels.syncUnreadFlag(parentId);
      } catch (error) {
        logger.warn(`[spawned-children] ${project.name} could not be restored: ${errorMessage(error)}`);
      }
    }
    const returnedCount = sessionsById.size - finishEndings.length;
    if (returnedCount > 0) logger.warn(`[spawned-children] ${returnedCount} came back after the restart`);
    return { projects, sessionsById, finishEndings: () => { for (const finishEnding of finishEndings) finishEnding(); }, deliverUnread: () => wakeBothSides(childIds) };
  }

  return { restore, unrestoredIds: (): ReadonlySet<string> => unrestoredIds };
}

export { createSpawnedChildRestore };
