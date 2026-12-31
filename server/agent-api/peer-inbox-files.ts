import fs from 'node:fs';
import path from 'node:path';

import { PeerInboxFile } from '../../shared/contracts/peer-messages.ts';
import { errorMessage } from '../../shared/text.ts';
import { configOwnedKeys } from '../machines/core/config-owned-keys.ts';
import { jsonStateLoadError, loadJsonStateFile, writeJsonAtomic } from '../json-file.ts';
import { createKeyedSerialQueue } from '../spawn-gate.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';

function inboxFilePaths({ folderPath, configPath }: { folderPath: string; configPath: string }): (sessionId: string) => string {
  const { keyOf } = configOwnedKeys(configPath);
  return (sessionId) => path.join(folderPath, `${keyOf(encodeURIComponent(sessionId))}.json`);
}

function createPeerInboxFiles({ peerInboxes, peerInboxFiles, logger }: Pick<AgentApiRuntime, 'peerInboxes' | 'peerInboxFiles' | 'logger'>, onLoaded: (sessionId: string) => void) {
  const writeQueue = createKeyedSerialQueue();
  const loadBySessionId = new Map<string, Promise<boolean>>();
  const filePathOf = peerInboxFiles === null ? null : inboxFilePaths(peerInboxFiles);

  async function readSaved(filePath: string, sessionId: string): Promise<boolean> {
    const outcome = await loadJsonStateFile({ filePath, parse: (raw) => PeerInboxFile.safeParse(raw).data ?? null });
    if (outcome.status === 'loaded') {
      peerInboxes.set(sessionId, outcome.value.inbox);
      onLoaded(sessionId);
      return true;
    }
    if (outcome.status === 'missing') return true;
    logger.warn(`[peer-messages] the saved messages for ${sessionId} cannot be read: ${errorMessage(jsonStateLoadError(outcome))}`);
    if (outcome.status !== 'unreadable') return true;
    loadBySessionId.delete(sessionId);
    return false;
  }

  function load(sessionId: string): Promise<boolean> {
    if (filePathOf === null) return Promise.resolve(true);
    const known = loadBySessionId.get(sessionId);
    if (known) return known;
    const reading = readSaved(filePathOf(sessionId), sessionId);
    loadBySessionId.set(sessionId, reading);
    return reading;
  }

  async function save(sessionId: string): Promise<string | null> {
    if (filePathOf === null) return null;
    const filePath = filePathOf(sessionId);
    try {
      await writeQueue.run(sessionId, async () => {
        const inbox = peerInboxes.get(sessionId);
        if (!inbox || inbox.unread.length === 0) {
          await fs.promises.rm(filePath, { force: true });
          return;
        }
        const file: PeerInboxFile = { version: 1, recipientId: sessionId, inbox: { ...inbox, unread: [...inbox.unread] } };
        await writeJsonAtomic(filePath, file, { mkdir: true, mode: 0o600 });
      });
      return null;
    } catch (error) {
      logger.warn(`[peer-messages] ${filePath} cannot be written: ${errorMessage(error)}`);
      return errorMessage(error);
    }
  }

  function saveSoon(sessionId: string): void {
    save(sessionId).catch((error: unknown) => { logger.warn(`[peer-messages] the messages for ${sessionId} cannot be saved: ${errorMessage(error)}`); });
  }

  function forget(sessionId: string): void {
    peerInboxes.delete(sessionId);
    loadBySessionId.delete(sessionId);
    saveSoon(sessionId);
  }

  return { load, save, saveSoon, forget };
}

export { createPeerInboxFiles };
