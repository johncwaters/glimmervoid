import fs from 'node:fs';
import path from 'node:path';
import type { FileHandle } from 'node:fs/promises';

import type { TraceRecord } from '../../shared/contracts/trace.ts';
import { MAX_RAW_LINE_CHARS, TraceRecord as TraceRecordSchema } from '../../shared/contracts/trace.ts';
import { maskSecretStrings } from '../../shared/secret-patterns.ts';
import { opensOperatorTurn } from '../../shared/trace-turn.ts';
import type { UsageLimit } from '../../shared/contracts/session.ts';

export interface TraceAppended {
  id: string;
  opensOperatorTurn: boolean;
  usageLimit: UsageLimit | null;
  transcriptPath: string | null;
}
import { containmentRefusalReason } from '../core/trace-tail-core.ts';
import { readSessionTracePage } from '../session/core/session-trace-core.ts';
import { isSafePathSegment } from '../core/upload-core.ts';
import { appendJsonLines } from '../json-file.ts';
import { errorMessage } from '../../shared/text.ts';
import { TRACE_SUFFIX } from './trace-wiring-context.ts';
import type { TraceWiringContext } from './trace-wiring-context.ts';

interface TracePageRequest {
  after: number;
  endingAt?: number | 'tail';
}

interface TracePage {
  records: TraceRecord[];
  start: number;
  next: number;
  reset: boolean;
  path: string;
}

interface RefusalIssue {
  path: readonly PropertyKey[];
  message: string;
}

function vendorSessionIdOf(record: unknown): string | null {
  if (typeof record !== 'object' || record === null || !('vendorSessionId' in record)) return null;
  return typeof record.vendorSessionId === 'string' && record.vendorSessionId.length > 0 ? record.vendorSessionId : null;
}

function isRewoundCursor(request: TracePageRequest, next: number): boolean {
  if (request.endingAt !== undefined) return false;
  return next < request.after;
}

const BOUNDED_TEXT_KINDS: ReadonlySet<string> = new Set(['command-output', 'agent-error', 'hook-message', 'usage_limit']);

function clippedToTraceLimits(record: unknown): unknown {
  if (typeof record !== 'object' || record === null || !('kind' in record)) return record;
  if (record.kind === 'raw' && 'line' in record && typeof record.line === 'string' && record.line.length > MAX_RAW_LINE_CHARS) return { ...record, line: record.line.slice(0, MAX_RAW_LINE_CHARS), truncated: true };
  if (record.kind === 'notice' && 'text' in record && typeof record.text === 'string') return { ...record, text: record.text.slice(0, MAX_RAW_LINE_CHARS) };
  const isBoundedText = typeof record.kind === 'string' && BOUNDED_TEXT_KINDS.has(record.kind);
  if (isBoundedText && 'text' in record && typeof record.text === 'string' && record.text.length > MAX_RAW_LINE_CHARS) return { ...record, text: record.text.slice(0, MAX_RAW_LINE_CHARS), truncated: true };
  return record;
}

function latestUsageLimitOf(records: readonly TraceRecord[]): UsageLimit | null {
  const latest = records.findLast((record) => record.kind === 'usage_limit');
  if (latest?.kind !== 'usage_limit') return null;
  return { resetsAtMs: latest.resetsAtMs, window: latest.window };
}

function sessionTraceFilePath(traceDirectory: string, glimmervoidSessionId: string): string | null {
  if (!isSafePathSegment(glimmervoidSessionId)) return null;
  return path.join(traceDirectory, `${glimmervoidSessionId}${TRACE_SUFFIX}`);
}

function hasNoticeLine(content: string, vendorSessionId: string, text: string): boolean {
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = TraceRecordSchema.safeParse(JSON.parse(line));
      if (parsed.success && parsed.data.kind === 'notice' && parsed.data.vendorSessionId === vendorSessionId && parsed.data.text === text) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

function appendTraceNoticeSync({
  traceDirectory,
  sessionId,
  vendorSessionId,
  text,
  ts,
}: {
  traceDirectory: string;
  sessionId: string;
  vendorSessionId: string;
  text: string;
  ts: number;
}): boolean {
  const filePath = sessionTraceFilePath(traceDirectory, sessionId);
  if (!filePath) return false;
  const candidate = clippedToTraceLimits({
    ts,
    uuid: null,
    parentUuid: null,
    vendorSessionId,
    kind: 'notice',
    text,
  });
  const parsed = TraceRecordSchema.safeParse(candidate);
  if (!parsed.success || parsed.data.kind !== 'notice') return false;
  const content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  if (hasNoticeLine(content, parsed.data.vendorSessionId, parsed.data.text)) return true;
  const lineBreak = content === '' || content.endsWith('\n') ? '' : '\n';
  fs.mkdirSync(traceDirectory, { recursive: true, mode: 0o700 });
  fs.appendFileSync(filePath, `${lineBreak}${JSON.stringify(parsed.data)}\n`, { mode: 0o600 });
  return true;
}

function createTraceRecordStore(context: TraceWiringContext) {
  const { traceDirectory, emitter, laneLog, nowFn, bindingByGlimmervoidSessionId, agentIdBySessionId, pendingRecordsBySessionId } = context;
  let hasEnsuredDirectory = false;

  function traceFilePath(glimmervoidSessionId: string): string | null {
    return sessionTraceFilePath(traceDirectory, glimmervoidSessionId);
  }

  async function readTracePage(glimmervoidSessionId: string, request: TracePageRequest): Promise<TracePage> {
    const filePath = traceFilePath(glimmervoidSessionId);
    if (!filePath) return { records: [], start: 0, next: 0, reset: isRewoundCursor(request, 0), path: '' };
    let handle: FileHandle | null = null;
    try {
      handle = await fs.promises.open(filePath, 'r');
      const openHandle = handle;
      const stat = await openHandle.stat();
      const page = await readSessionTracePage({
        after: request.after,
        ...(request.endingAt !== undefined ? { endingAt: request.endingAt } : {}),
        size: stat.size,
        now: nowFn(),
        vendorSessionId: bindingByGlimmervoidSessionId.get(glimmervoidSessionId)?.vendorSessionId ?? 'unknown',
        readBytes: async (offset: number, byteCount: number) => {
          const buffer = Buffer.alloc(byteCount);
          const { bytesRead } = await openHandle.read(buffer, 0, byteCount, offset);
          return buffer.subarray(0, bytesRead);
        },
      });
      return { ...page, reset: isRewoundCursor(request, page.next), path: filePath };
    } catch (error) {
      if (containmentRefusalReason(error) !== 'missing') throw error;
      return { records: [], start: 0, next: 0, reset: isRewoundCursor(request, 0), path: filePath };
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  function queueRecord(glimmervoidSessionId: string, record: unknown): void {
    if (!traceFilePath(glimmervoidSessionId)) return;
    const deliveredValues = context.deliveredSecretValuesBySessionId.get(glimmervoidSessionId)?.() ?? [];
    const maskedRecord = maskSecretStrings(record, deliveredValues);
    const parsed = TraceRecordSchema.safeParse(clippedToTraceLimits(maskedRecord));
    if (!parsed.success) {
      laneLog.warn('record refused', { session: glimmervoidSessionId });
      const refusalNotice = refusalNoticeOf(glimmervoidSessionId, maskedRecord, parsed.error.issues[0]);
      if (refusalNotice) appendPending(glimmervoidSessionId, refusalNotice);
      return;
    }
    appendPending(glimmervoidSessionId, parsed.data);
  }

  function appendPending(glimmervoidSessionId: string, record: TraceRecord): void {
    const existing = pendingRecordsBySessionId.get(glimmervoidSessionId);
    if (existing) {
      existing.push(record);
      return;
    }
    pendingRecordsBySessionId.set(glimmervoidSessionId, [record]);
  }

  function refusalNoticeOf(glimmervoidSessionId: string, record: unknown, issue: RefusalIssue | undefined): TraceRecord | null {
    const vendorSessionId = vendorSessionIdOf(record) ?? bindingByGlimmervoidSessionId.get(glimmervoidSessionId)?.vendorSessionId ?? 'unknown';
    const agentId = agentIdBySessionId.get(glimmervoidSessionId) ?? 'unknown agent';
    const failingField = issue && issue.path.length > 0 ? issue.path.join('.') : 'record';
    const notice = TraceRecordSchema.safeParse({
      ts: nowFn(),
      uuid: null,
      parentUuid: null,
      vendorSessionId,
      kind: 'notice',
      text: `${agentId} record refused at ${failingField}: ${issue?.message ?? 'not a trace record'}`.slice(0, MAX_RAW_LINE_CHARS),
    });
    return notice.success ? notice.data : null;
  }

  function requeueAtHead(glimmervoidSessionId: string, records: TraceRecord[]): void {
    const queuedSince = pendingRecordsBySessionId.get(glimmervoidSessionId) || [];
    pendingRecordsBySessionId.set(glimmervoidSessionId, [...records, ...queuedSince]);
  }

  async function flushSession(glimmervoidSessionId: string): Promise<boolean> {
    const records = pendingRecordsBySessionId.get(glimmervoidSessionId);
    pendingRecordsBySessionId.delete(glimmervoidSessionId);
    const filePath = traceFilePath(glimmervoidSessionId);
    if (!filePath || !records || records.length === 0) return true;
    try {
      await appendJsonLines(filePath, records, { mkdir: !hasEnsuredDirectory, mode: 0o600 });
      hasEnsuredDirectory = true;
      const appended: TraceAppended = { id: glimmervoidSessionId, opensOperatorTurn: records.some(opensOperatorTurn), usageLimit: latestUsageLimitOf(records), transcriptPath: context.bindingByGlimmervoidSessionId.get(glimmervoidSessionId)?.requestedTranscriptPath ?? null };
      emitter.emit('trace-appended', appended);
      return true;
    } catch (error) {
      laneLog.warn('append failed', { session: glimmervoidSessionId, error: errorMessage(error) });
      requeueAtHead(glimmervoidSessionId, records);
      return false;
    }
  }

  async function flushEverySession(): Promise<void> {
    for (const glimmervoidSessionId of [...pendingRecordsBySessionId.keys()]) await flushSession(glimmervoidSessionId);
  }

  return { traceFilePath, readTracePage, queueRecord, flushSession, flushEverySession };
}

type TraceRecordStore = ReturnType<typeof createTraceRecordStore>;

export { appendTraceNoticeSync, createTraceRecordStore };
export type { TracePage, TracePageRequest, TraceRecordStore };
