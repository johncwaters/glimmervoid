import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { TraceRecord } from '../../shared/contracts/trace.ts';
import type { CatalogAgentId } from '../../shared/contracts/agent-models.ts';
import { claudeProjectsDir } from '../../session/core/conversation-history.ts';
import { traceRecordsFromTranscriptLine } from '../core/trace-core.ts';
import { codexRecordsFromLine } from '../core/conversation/codex-core.ts';
import { codexRolloutRoots } from '../../session/adapters/codex.ts';
import { antigravityRecordsFromLine } from '../core/conversation/antigravity-core.ts';
import { piRecordsFromLine } from '../core/conversation/pi-core.ts';
import { piSessionRoots, piSettingsPath } from '../core/pi-paths-core.ts';
import { isPathInside } from '../../shared/paths.ts';

type TranscriptLineContext = Parameters<typeof traceRecordsFromTranscriptLine>[1];

interface TranscriptConversationSource {
  kind: 'transcript';
  containmentRoots(agentEnv: Record<string, string | undefined>): string[] | Promise<string[]>;
  recordsFromLine(rawLine: string, context: TranscriptLineContext): TraceRecord[];
  locateTranscript?(vendorSessionId: string, agentEnv: Record<string, string | undefined>): Promise<string | null>;
}

type ConversationSource =
  | TranscriptConversationSource
  | { kind: 'none'; reason: string };

const ANTIGRAVITY_BRAIN_FOLDERS = ['antigravity-cli', 'antigravity'];
const ANTIGRAVITY_CONVERSATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANTIGRAVITY_TRANSCRIPT_PATH = ['.system_generated', 'logs', 'transcript_full.jsonl'];

function antigravityBrainRoots(): string[] {
  return ANTIGRAVITY_BRAIN_FOLDERS.map((folder) => path.join(os.homedir(), '.gemini', folder, 'brain'));
}

async function locateAntigravityTranscript(conversationId: string): Promise<string | null> {
  if (!ANTIGRAVITY_CONVERSATION_ID_PATTERN.test(conversationId)) return null;
  for (const brainRoot of antigravityBrainRoots()) {
    const transcriptPath = path.join(brainRoot, conversationId, ...ANTIGRAVITY_TRANSCRIPT_PATH);
    const isTranscriptFile = await fsPromises.stat(transcriptPath).then((stats) => stats.isFile(), () => false);
    if (isTranscriptFile) return transcriptPath;
  }
  return null;
}

async function piContainmentRoots(): Promise<string[]> {
  const settingsText = await fsPromises.readFile(piSettingsPath(process.env, os.homedir()), 'utf8').catch(() => '');
  return piSessionRoots(process.env, os.homedir(), settingsText);
}

const conversationSourceByAgentId = {
  'claude-code': {
    kind: 'transcript',
    containmentRoots: () => [claudeProjectsDir(process.env, os.homedir())],
    recordsFromLine: traceRecordsFromTranscriptLine,
  },
  codex: {
    kind: 'transcript',
    containmentRoots: codexRolloutRoots,
    recordsFromLine: codexRecordsFromLine,
  },
  antigravity: {
    kind: 'transcript',
    containmentRoots: antigravityBrainRoots,
    recordsFromLine: antigravityRecordsFromLine,
    locateTranscript: locateAntigravityTranscript,
  },
  pi: {
    kind: 'transcript',
    containmentRoots: piContainmentRoots,
    recordsFromLine: piRecordsFromLine,
  },
} satisfies Record<CatalogAgentId, ConversationSource>;

const BEST_EFFORT_SOURCE: ConversationSource = { kind: 'none', reason: 'best-effort agents keep no conversation' };

function hasConversationSource(agentId: string): agentId is CatalogAgentId {
  return Object.hasOwn(conversationSourceByAgentId, agentId);
}

function conversationSourceOf(agentId: string): ConversationSource {
  if (!hasConversationSource(agentId)) return BEST_EFFORT_SOURCE;
  return conversationSourceByAgentId[agentId];
}

function transcriptSourceOf(agentId: string): TranscriptConversationSource | null {
  const source = conversationSourceOf(agentId);
  return source.kind === 'transcript' ? source : null;
}

async function containmentRootFor(source: TranscriptConversationSource, agentEnv: Record<string, string | undefined>, candidatePath: string): Promise<string> {
  const roots = await source.containmentRoots(agentEnv);
  return roots.find((root) => isPathInside(path.resolve(root), candidatePath, { allowEqual: false })) ?? roots[0];
}

export { containmentRootFor, transcriptSourceOf };
export type { TranscriptConversationSource };
