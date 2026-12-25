import { isKnownAgentId } from '../../session/adapters/index.ts';
import type { Session } from '../../session/sessions.ts';
import type { StoredSpawnedChild } from '../../shared/contracts/spawned-children.ts';
import { errorMessage } from '../../shared/text.ts';
import { STATES } from '../../shared/states.ts';
import type { RestoredSpawnedChildren } from '../session/core/session-registry-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { isUnfinished } from './child-attachment.ts';
import type { AttachmentFor } from './child-attachment.ts';
import type { ChildChannels } from './child-channels.ts';
import type { ChildParent } from './home-parent.ts';

const ENDED_CHILD = Object.freeze({ state: STATES.DONE, _destroyed: true });

type ReopenedChild = { session: Session; finishEnding: (() => void) | null };

function createSpawnedChildRestore({ childRecord, listAllSessions, logger }: AgentApiRuntime, channels: ChildChannels, attachmentFor: AttachmentFor) {
  const unrestoredIds = new Set<string>();

  function reopenEnded(parent: ChildParent, stored: StoredSpawnedChild, ending: NonNullable<StoredSpawnedChild['ending']>): void {
    const { project: { id, name }, toParent, toChild } = stored;
    childRecord.open(stored, parent);
    channels.openPlacedChannel(parent, id, name, ENDED_CHILD, () => {}, { toParent, toChild });
    childRecord.noteEnding(id, ending);
  }

  function reopen(parent: ChildParent, stored: StoredSpawnedChild): ReopenedChild {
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

  function restoreChild(stored: StoredSpawnedChild, parentById: ReadonlyMap<string, ChildParent>): ReopenedChild | null {
    const { project: { id, name }, agentId, parentId, ending } = stored;
    const parent = parentById.get(parentId);
    if (parent === undefined) {
      logger.warn(`[spawned-children] ${name} does not come back: the session that started it is gone`);
      childRecord.forgetStored(id);
      return null;
    }
    if (ending?.isSettled) {
      reopenEnded(parent, stored, ending);
      return null;
    }
    if (isKnownAgentId(agentId)) return reopen(parent, stored);
    unrestoredIds.add(id);
    logger.warn(`[spawned-children] ${name} does not come back: its agent ${agentId} is not installed`);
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

  return { restore, unrestoredIds: (): ReadonlySet<string> => unrestoredIds };
}

export { createSpawnedChildRestore };
