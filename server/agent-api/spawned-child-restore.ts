import { isKnownAgentId } from '../../session/adapters/index.ts';
import type { Session } from '../../session/sessions.ts';
import type { StoredHeldFor, StoredSpawnedChild, WaitCause } from '../../shared/contracts/spawned-children.ts';
import { clock } from '../../shared/clock.ts';
import { errorMessage } from '../../shared/text.ts';
import { STATES } from '../../shared/states.ts';
import { hasWakingUnread, postToMailbox } from '../core/child-channel-core.ts';
import type { RestoredSpawnedChildren } from '../session/core/session-registry-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { isUnfinished } from './child-attachment.ts';
import type { AttachmentFor } from './child-attachment.ts';
import type { ChildChannels } from './child-channels.ts';
import type { HomeChildren } from './home-children.ts';
import type { ChildParent } from './home-parent.ts';
import { storedMailboxOf } from './spawned-child-record.ts';

const ENDED_CHILD = Object.freeze({ state: STATES.DONE, _destroyed: true });

type ReopenedChild = { session: Session; finishEnding: (() => void) | null };

function withUnusedSeqs({ toParent, ...stored }: StoredSpawnedChild): StoredSpawnedChild {
  return { ...stored, toParent: { ...toParent, nextSeq: Math.max(toParent.nextSeq, clock.nowMs()) } };
}

function describeWaitCause(waitCause: WaitCause, { agentId }: StoredSpawnedChild): string {
  return waitCause === 'home-unpaired' ? 'the machine that started it is no longer paired' : `its agent ${agentId} is not installed`;
}

function createChildReopening({ childIdsToDiscard, childRecord }: AgentApiRuntime, channels: ChildChannels, attachmentFor: AttachmentFor) {
  function openWithoutSession(parent: ChildParent, stored: StoredSpawnedChild): void {
    const { project: { id, name }, toParent, toChild } = stored;
    childRecord.open(stored, parent, stored);
    channels.openPlacedChannel(parent, id, name, ENDED_CHILD, () => {}, { toParent, toChild });
    childRecord.noteStarted(id, stored.hadWorktree);
  }

  function openWaiting(parent: ChildParent, stored: StoredSpawnedChild, waitCause: WaitCause): void {
    if (stored.toldWaitCause === waitCause) {
      openWithoutSession(parent, stored);
      return;
    }
    const text = `${stored.project.name} did not start again after Glimmervoid restarted: ${describeWaitCause(waitCause, stored)}. Its conversation and its work are kept, and it starts again with Glimmervoid once that is fixed; you can also close it and spawn a replacement`;
    const toParent = storedMailboxOf(postToMailbox(stored.toParent, { author: 'glimmervoid', text, at: clock.nowMs(), wakes: true }));
    openWithoutSession(parent, { ...stored, toldWaitCause: waitCause, toParent });
  }

  function relinkWaiting(parent: Session): void {
    for (const stored of childRecord.waitingUnder(parent.id)) openWithoutSession(parent, stored);
    channels.syncUnreadFlag(parent.id);
  }

  function reopenWithSession(parent: ChildParent, stored: StoredSpawnedChild): ReopenedChild {
    const { ending } = stored;
    const attachment = attachmentFor(parent, stored, stored);
    parent.beginAgentSpawn();
    parent.finishAgentSpawn();
    try {
      const session = attachment.open();
      attachment.noteStarted();
      if (ending?.isDiscardRequested) childIdsToDiscard.add(stored.project.id);
      if (ending) childRecord.noteEnding(stored.project.id, ending);
      return { session, finishEnding: ending && (() => attachment.finishEnding(ending.cause)) };
    } catch (error) {
      parent.noteAgentChildExit();
      throw error;
    }
  }

  function openEndedHomeEgress(parent: ChildParent, stored: StoredSpawnedChild): void {
    const text = `${stored.project.name} stopped when this machine restarted, because its home-subscription egress bridge does not survive a restart. Spawn a new session if more work is needed.`;
    const toParent = storedMailboxOf(postToMailbox(stored.toParent, { author: 'glimmervoid', text, at: clock.nowMs(), wakes: true, stopReason: 'lost' }));
    openWithoutSession(parent, { ...stored, toParent });
    childRecord.noteEnding(stored.project.id, { cause: 'exited', isSettled: true });
  }

  function reopenUnder(parent: ChildParent, stored: StoredSpawnedChild): ReopenedChild | null {
    if (stored.ending?.isSettled) {
      openWithoutSession(parent, stored);
      childRecord.noteEnding(stored.project.id, stored.ending);
      return null;
    }
    if (stored.isHomeEgress === true) {
      openEndedHomeEgress(parent, stored);
      return null;
    }
    return reopenWithSession(parent, stored);
  }

  return { openWaiting, relinkWaiting, reopenUnder };
}

type ChildReopening = ReturnType<typeof createChildReopening>;

function createHomeChildReopening({ config }: AgentApiRuntime, { tellParent }: ChildChannels, { openWaiting, reopenUnder }: ChildReopening, { rehold, stopHolding }: HomeChildren) {
  function tellParentOfStoppedWork({ project: { id, name } }: StoredSpawnedChild): void {
    tellParent(id, `${name} was cut off by a restart of Glimmervoid and stays stopped, because auto-resume is off there. Its work is kept: send it a message to start it again`);
  }

  function reopenForHome(stored: StoredSpawnedChild, heldFor: StoredHeldFor, waitCause: WaitCause | null): ReopenedChild | null {
    const heldPhase = waitCause === null ? 'held' : 'waiting';
    const parent = rehold(stored, heldFor, stored.ending?.isSettled || stored.isHomeEgress === true ? 'ended' : heldPhase);
    try {
      if (waitCause !== null) {
        openWaiting(parent, stored, waitCause);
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

function createWaitingChildren({ linkedHomes, logger }: AgentApiRuntime) {
  const waitingIds = new Set<string>();

  function waitCauseOf({ agentId, ending, heldFor, isHomeEgress }: StoredSpawnedChild): WaitCause | null {
    if (ending?.isSettled || isHomeEgress === true) return null;
    if (heldFor !== undefined && !linkedHomes.isTrusted(heldFor.deviceId, heldFor.linkKind)) return 'home-unpaired';
    return isKnownAgentId(agentId) ? null : 'agent-missing';
  }

  function noteWaiting(stored: StoredSpawnedChild): WaitCause | null {
    const waitCause = waitCauseOf(stored);
    if (waitCause === null) return null;
    waitingIds.add(stored.project.id);
    logger.warn(`[spawned-children] ${stored.project.name} does not come back: ${describeWaitCause(waitCause, stored)}`);
    return waitCause;
  }

  return { noteWaiting, waitingIds: (): ReadonlySet<string> => waitingIds };
}

function createSpawnedChildRestore(runtime: AgentApiRuntime, channels: ChildChannels, attachmentFor: AttachmentFor, homeChildren: HomeChildren) {
  const { childRecord, listAllSessions, logger } = runtime;
  const reopening = createChildReopening(runtime, channels, attachmentFor);
  const { reopenForHome } = createHomeChildReopening(runtime, channels, reopening, homeChildren);
  const { noteWaiting, waitingIds } = createWaitingChildren(runtime);

  function restoreChild(stored: StoredSpawnedChild, parentById: ReadonlyMap<string, ChildParent>): ReopenedChild | null {
    const { project: { id, name }, parentId, heldFor } = stored;
    if (heldFor !== undefined) return reopenForHome(withUnusedSeqs(stored), heldFor, noteWaiting(stored));
    if (stored.ending?.isSettled && stored.ending.cause === 'parent-closed' && !hasWakingUnread(stored.toParent)) {
      childRecord.forgetStored(id);
      return null;
    }
    const parent = parentById.get(parentId);
    if (parent === undefined) {
      logger.warn(`[spawned-children] ${name} does not come back: the session that started it is gone`);
      childRecord.forgetStored(id);
      return null;
    }
    const waitCause = noteWaiting(stored);
    if (waitCause === null) return reopening.reopenUnder(parent, stored);
    reopening.openWaiting(parent, stored, waitCause);
    return null;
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

  return { restore, relinkWaiting: reopening.relinkWaiting, unrestoredIds: waitingIds };
}

export { createSpawnedChildRestore };
