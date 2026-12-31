import fsp from 'node:fs/promises';
import path from 'node:path';
import { unreadNoticeFlagPath } from '../../detection/settings-injector.ts';
import { errorMessage, isMissingFileError } from '../../shared/text.ts';
import { hasWakingUnread } from '../core/mailbox-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import { isHomeParent } from './home-parent.ts';

function createUnreadFlags({ channelsByChildId, peerInboxes, linksByChildId, placedLinksByChildId, logger }: Pick<AgentApiRuntime, 'channelsByChildId' | 'peerInboxes' | 'linksByChildId' | 'placedLinksByChildId' | 'logger'>) {
  const syncBySessionId = new Map<string, Promise<void>>();
  const errorLoggedSessionIds = new Set<string>();

  function reportSyncFailureOnce(sessionId: string, error: unknown): void {
    if (errorLoggedSessionIds.has(sessionId)) return;
    errorLoggedSessionIds.add(sessionId);
    logger.warn(`[child-channels] could not update unread flag for ${sessionId} (falling back to turn-end wake): ${errorMessage(error)}`);
  }

  function hasAnyWakingUnreadFor(sessionId: string): boolean {
    const peerInbox = peerInboxes.get(sessionId);
    if (peerInbox && hasWakingUnread(peerInbox)) return true;
    for (const channel of channelsByChildId.values()) {
      if (channel.childId === sessionId && hasWakingUnread(channel.toChild)) return true;
      if (channel.parentId === sessionId && hasWakingUnread(channel.toParent)) return true;
    }
    return false;
  }

  function hasAnyChannelFor(sessionId: string): boolean {
    for (const channel of channelsByChildId.values()) {
      if (channel.childId === sessionId || channel.parentId === sessionId) return true;
    }
    return false;
  }

  function isParentOnAnotherMachine(sessionId: string): boolean {
    return [...linksByChildId.values(), ...placedLinksByChildId.values()].some(({ parent }) => isHomeParent(parent) && parent.id === sessionId);
  }

  function syncUnreadFlag(sessionId: string): void {
    if (isParentOnAnotherMachine(sessionId)) return;
    const previous = syncBySessionId.get(sessionId) ?? Promise.resolve();
    const next = previous.then(async () => {
      const flagPath = unreadNoticeFlagPath(sessionId);
      if (hasAnyWakingUnreadFor(sessionId)) {
        await fsp.mkdir(path.dirname(flagPath), { recursive: true, mode: 0o700 });
        await fsp.writeFile(flagPath, '', { mode: 0o600 });
        return;
      }
      try {
        await fsp.unlink(flagPath);
      } catch (error) {
        if (!isMissingFileError(error)) throw error;
      }
    }).catch((error) => {
      reportSyncFailureOnce(sessionId, error);
    }).finally(() => {
      if (syncBySessionId.get(sessionId) === next) syncBySessionId.delete(sessionId);
    });
    syncBySessionId.set(sessionId, next);
  }

  function clearFlagErrorAfterSync(sessionId: string): void {
    const pending = syncBySessionId.get(sessionId);
    if (!pending) {
      errorLoggedSessionIds.delete(sessionId);
      return;
    }
    void pending.finally(() => {
      if (!hasAnyChannelFor(sessionId)) errorLoggedSessionIds.delete(sessionId);
    });
  }

  return { clearFlagErrorAfterSync, syncUnreadFlag };
}

export { createUnreadFlags };
