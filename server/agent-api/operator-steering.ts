import fs from 'node:fs';
import path from 'node:path';
import type { Session } from '../../session/sessions.ts';
import type { AgentSteeringRequest } from '../../shared/contracts/session.ts';
import type { AgentReplyOf } from '../core/agent-api-core.ts';
import {
  STEERING_TRACE_CHUNK_BYTES,
  createOperatorPromptStreamExtractor,
  selectSteeringWindow,
} from '../core/operator-steering-core.ts';
import type { OperatorPromptEntry } from '../core/operator-steering-core.ts';
import { isSafePathSegment } from '../core/upload-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';

const MAX_PARENT_WALK_DEPTH = 32;

function resolveRootSessionId(
  session: Session,
  runtime: Pick<AgentApiRuntime, 'channelsByChildId' | 'findSessionById'>,
): string {
  const visited = new Set<string>([session.id]);
  let currentId = session.id;
  let currentSession: Session | null = session;
  for (let depth = 0; depth < MAX_PARENT_WALK_DEPTH; depth += 1) {
    const parentId = runtime.channelsByChildId.get(currentId)?.parentId ?? currentSession?.parent?.sessionId ?? null;
    if (!parentId || visited.has(parentId)) return currentId;
    visited.add(parentId);
    currentId = parentId;
    currentSession = runtime.findSessionById(parentId);
  }
  return currentId;
}

async function readOperatorPromptsFromTrace(
  tracesDirectory: string | null,
  sessionId: string,
): Promise<OperatorPromptEntry[]> {
  if (!tracesDirectory || !isSafePathSegment(sessionId)) return [];
  const filePath = path.join(tracesDirectory, `${sessionId}.jsonl`);
  const extractor = createOperatorPromptStreamExtractor();
  try {
    const stream = fs.createReadStream(filePath, {
      highWaterMark: STEERING_TRACE_CHUNK_BYTES,
      encoding: 'utf8',
    });
    for await (const rawChunk of stream) {
      const chunk: unknown = rawChunk;
      if (typeof chunk === 'string') extractor.push(chunk);
      if (Buffer.isBuffer(chunk)) extractor.push(chunk.toString('utf8'));
    }
    return extractor.finish();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw error;
  }
}

async function handleSteeringVerb(
  session: Session,
  request: AgentSteeringRequest,
  runtime: Pick<AgentApiRuntime, 'channelsByChildId' | 'findSessionById' | 'tracesDirectory'>,
): Promise<AgentReplyOf<'steering'>> {
  const rootSessionId = resolveRootSessionId(session, runtime);
  const allPrompts = await readOperatorPromptsFromTrace(runtime.tracesDirectory, rootSessionId);
  const window = selectSteeringWindow(allPrompts, request);
  return { status: 200, body: { ok: true, rootSessionId, ...window } };
}

export { handleSteeringVerb };
