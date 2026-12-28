import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codexRolloutRoots } from '../../session/adapters/codex.ts';
import { getAdapter } from '../../session/adapters/index.ts';
import { piConversationFiles, piConversationRoots } from '../../session/adapters/pi-sessions.ts';
import { RESUME_ID_RE, resolveResumeTarget } from '../../session/core/auto-resume.ts';
import type { Session } from '../../session/sessions.ts';
import { codexSessionIdFromPath } from '../usage/core/usage-codex-core.ts';
import { projectDirCandidates } from '../usage/core/usage-scan-core.ts';

type ConversationHolder = Pick<Session, 'name' | 'resumeSessionId'>;

interface ConversationSearch {
  isFound: boolean;
  searchedFolders: readonly string[];
}

function searchClaudeConversation(conversationId: string, sessionFolders: readonly string[]): ConversationSearch {
  const projectsDirs = projectDirCandidates(process.env, [], os.homedir());
  const resumeTarget = resolveResumeTarget(
    { resumeSessionId: conversationId, transcriptPath: null, projectsDirs, cwds: sessionFolders.filter(Boolean) },
    { existsSync: fs.existsSync, readdirSync: fs.readdirSync },
  );
  return { isFound: resumeTarget.resumeSessionId !== null, searchedFolders: projectsDirs };
}

function readableEntriesOf(folder: string): fs.Dirent[] {
  try {
    return fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

function hasCodexRollout(folder: string, conversationId: string): boolean {
  return readableEntriesOf(folder).some((entry) => {
    if (entry.isDirectory()) return hasCodexRollout(path.join(folder, entry.name), conversationId);
    return entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl') && codexSessionIdFromPath(entry.name) === conversationId;
  });
}

function realFolderOf(folder: string): string {
  try {
    return fs.realpathSync(folder);
  } catch {
    return folder;
  }
}

function searchCodexConversation(conversationId: string): ConversationSearch {
  const rolloutRoots = [...new Set(codexRolloutRoots(process.env).map(realFolderOf))];
  return { isFound: rolloutRoots.some((rolloutRoot) => hasCodexRollout(rolloutRoot, conversationId)), searchedFolders: rolloutRoots };
}

function searchPiConversation(conversationId: string): ConversationSearch {
  return { isFound: piConversationFiles(conversationId).length > 0, searchedFolders: piConversationRoots() };
}

const conversationSearchByVendor: ReadonlyMap<string, (conversationId: string, sessionFolders: readonly string[]) => ConversationSearch> = new Map([
  ['claude', searchClaudeConversation],
  ['codex', searchCodexConversation],
  ['pi', searchPiConversation],
]);

function conversationHolderRefusal(conversationId: string, otherSessions: readonly ConversationHolder[]): string | null {
  const comparableId = conversationId.toLowerCase();
  const holder = otherSessions.find((session) => session.resumeSessionId?.toLowerCase() === comparableId);
  if (!holder) return null;
  return `That conversation belongs to the session "${holder.name}"; use that session instead, or pick another conversation.`;
}

function conversationResumeRefusal(agentId: string, conversationId: string, sessionFolders: readonly string[], liveSessions: readonly ConversationHolder[]): string | null {
  const adapter = getAdapter(agentId);
  if (!adapter?.capabilities.resume) return `A ${adapter?.label ?? agentId} session cannot resume a conversation`;
  if (!RESUME_ID_RE.test(conversationId)) return 'Invalid conversation id';
  const holderRefusal = conversationHolderRefusal(conversationId, liveSessions);
  if (holderRefusal !== null) return holderRefusal;
  const search = conversationSearchByVendor.get(adapter.usageVendor)?.(conversationId, sessionFolders);
  if (!search || search.isFound) return null;
  return `No conversation ${conversationId} was found under ${search.searchedFolders.join(', ')}`;
}

export { conversationHolderRefusal, conversationResumeRefusal };
