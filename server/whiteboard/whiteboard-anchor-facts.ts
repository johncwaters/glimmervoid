import path from 'node:path';

import { openContainedFile } from '../contained-file.ts';
import type { ContainmentRefusal } from '../core/trace-tail-core.ts';
import type { ChangeScope } from '../../session/worktree/worktree-lifecycle-context.ts';
import { parseRef } from '../../shared/whiteboard-anchor-core.ts';
import type { ChangedPath, ChangeFacts, FileFact, ParsedRef } from '../../shared/whiteboard-anchor-core.ts';
import { hashText } from '../core/text-hash-core.ts';
import { errorMessage } from '../../shared/text.ts';

const MAX_ANCHOR_FILE_BYTES = 512 * 1024;
const NEWLINE_BYTE = 0x0a;

const PROBLEM_BY_REFUSAL: Readonly<Record<ContainmentRefusal, string>> = {
  missing: 'no such file',
  unreadable: 'the file could not be read',
  'outside-root': 'the path leads outside the code session worktree, so it was not read',
  'not-a-regular-file': 'it is not a file',
  'root-unresolvable': 'the code session worktree could not be read',
};

function lineCountOf(bytes: Uint8Array): number {
  let newlineCount = 0;
  for (const byte of bytes) if (byte === NEWLINE_BYTE) newlineCount += 1;
  const hasUnterminatedLastLine = bytes.length > 0 && bytes[bytes.length - 1] !== NEWLINE_BYTE;
  return newlineCount + (hasUnterminatedLastLine ? 1 : 0);
}

interface ReadAnchorFile {
  fact: FileFact;
  lines: readonly string[] | null;
}

interface AnchorFileFacts {
  fileFactByPath: Map<string, FileFact>;
  hashByRef: Map<string, string | null>;
}

async function anchorFileOf(root: string, refPath: string): Promise<ReadAnchorFile> {
  const opened = await openContainedFile(path.join(root, refPath), root);
  if (!opened.ok) return { fact: { problem: PROBLEM_BY_REFUSAL[opened.reason] }, lines: null };
  const { handle, stat } = opened.file;
  try {
    if (stat.size > MAX_ANCHOR_FILE_BYTES) return { fact: { lineCount: null }, lines: null };
    const bytes = await handle.readFile();
    return { fact: { lineCount: lineCountOf(bytes) }, lines: bytes.toString('utf8').split('\n') };
  } catch {
    return { fact: { problem: PROBLEM_BY_REFUSAL.unreadable }, lines: null };
  } finally {
    await handle.close().catch(() => {});
  }
}

function hashOfRefLines(parsed: ParsedRef, lines: readonly string[] | null, lineCount: number | null): string | null {
  if (lines === null || lineCount === null) return null;
  if (parsed.startLine === null) return hashText(lines.join('\n'));
  const endLine = parsed.endLine ?? parsed.startLine;
  if (endLine > lineCount) return null;
  return hashText(lines.slice(parsed.startLine - 1, endLine).join('\n'));
}

async function readAnchorFileFacts(root: string, refs: readonly string[]): Promise<AnchorFileFacts> {
  const parsedRefsByPath = new Map<string, { ref: string; parsed: ParsedRef }[]>();
  for (const ref of refs) {
    const parsed = parseRef(ref);
    if (!('path' in parsed)) continue;
    const parsedRefsOfPath = parsedRefsByPath.get(parsed.path) ?? [];
    parsedRefsOfPath.push({ ref, parsed });
    parsedRefsByPath.set(parsed.path, parsedRefsOfPath);
  }
  const fileFactByPath = new Map<string, FileFact>();
  const hashByRef = new Map<string, string | null>();
  for (const [refPath, parsedRefs] of parsedRefsByPath) {
    const file = await anchorFileOf(root, refPath);
    fileFactByPath.set(refPath, file.fact);
    for (const { ref, parsed } of parsedRefs) hashByRef.set(ref, hashOfRefLines(parsed, file.lines, 'lineCount' in file.fact ? file.fact.lineCount : null));
  }
  return { fileFactByPath, hashByRef };
}

const CHANGE_STATUS_LETTERS = new Set(['A', 'C', 'M', 'T', 'D', 'R', '?']);

function pathsOfNameStatus(nameStatusText: string): string[] {
  const fields = nameStatusText.split(String.fromCharCode(0));
  const changedPaths: string[] = [];
  let fieldIndex = 0;
  while (fieldIndex < fields.length) {
    const statusLetter = fields[fieldIndex].charAt(0);
    fieldIndex++;
    if (!statusLetter) continue;
    const isTwoPathRecord = statusLetter === 'R' || statusLetter === 'C';
    const currentPath = fields[fieldIndex + (isTwoPathRecord ? 1 : 0)] ?? '';
    fieldIndex += isTwoPathRecord ? 2 : 1;
    if (CHANGE_STATUS_LETTERS.has(statusLetter) && currentPath) changedPaths.push(currentPath);
  }
  return changedPaths;
}

function changedPathsOfScope(scope: ChangeScope): ChangedPath[] {
  const isCommittedByPath = new Map<string, boolean>();
  for (const committedPath of pathsOfNameStatus(scope.committedNameStatus)) isCommittedByPath.set(committedPath, true);
  for (const uncommittedPath of pathsOfNameStatus(scope.uncommittedNameStatus)) isCommittedByPath.set(uncommittedPath, false);
  return [...isCommittedByPath].map(([repoPath, isCommitted]) => ({ path: `${scope.sessionPathPrefix}${repoPath}`, isCommitted }));
}

async function readChangeFacts(readChangeScopes: () => Promise<ChangeScope[]>): Promise<ChangeFacts | null> {
  try {
    const scopes = await readChangeScopes();
    return scopes.length === 0 ? null : { changedPaths: scopes.flatMap(changedPathsOfScope), error: null };
  } catch (error) {
    return { changedPaths: [], error: errorMessage(error) };
  }
}

export { readAnchorFileFacts, readChangeFacts };
