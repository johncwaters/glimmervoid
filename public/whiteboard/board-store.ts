import type { ServerMessage, ServerMessageOf } from '#shared/contracts/control-messages.ts';
import type { LocatedBoxes, SlideChain, WhiteboardPatch } from '#shared/contracts/control/whiteboard-messages.ts';
import { boardLinkTargetOfUrl } from '#shared/board-link.ts';
import type { BoardLinkTarget } from '#shared/board-link.ts';
import type { BoardReview, BoardSummary, BoxMedia, OperatorOp } from '#shared/contracts/whiteboard.ts';
import type { DiffBefore } from '#shared/contracts/control/whiteboard-messages.ts';
import { BoardFileImportReply, BoardMediaUploadReply, WHITEBOARD_ASSET_ROUTE, WHITEBOARD_FILE_ROUTE } from '#shared/contracts/whiteboard.ts';
import { ANSWER_UNKNOWN_TEXT, sendControlRequest } from '../control-ws.ts';
import { DEFAULT_REPLY_TIMEOUT_MS, reportHeaderError, requestFailureText } from '../action-status.ts';
import { SESSION_CLOSE_UNDO_WINDOW_MS } from '../session-actions.ts';

type WhiteboardReplyMessage = ServerMessageOf<'whiteboard-result'> | ServerMessageOf<'whiteboard-read-result'>;
type BoardCommandOutcome = { ok: true; reply: WhiteboardReplyMessage } | { ok: false; error: string; isConflict: boolean };
type BoardListener = (boardId: string) => void;

const listListeners: (() => void)[] = [];
const boardListeners: BoardListener[] = [];
let boardSummaries: BoardSummary[] = [];
let boardsBySessionId = new Map<string, BoardSummary[]>();
let boardByProject = new Map<string, BoardSummary>();
const pendingDeleteByBoardId = new Map<string, { timer: number; startedAt: number }>();
const deletingBoardIds = new Set<string>();

function notifyList(): void {
  for (const listener of [...listListeners]) listener();
}

function notifyBoard(boardId: string): void {
  for (const listener of boardListeners) listener(boardId);
}

function isWhiteboardResult(message: ServerMessage): message is WhiteboardReplyMessage {
  return message.type === 'whiteboard-result' || message.type === 'whiteboard-read-result';
}

type BoardCommandType =
  | 'whiteboard-connect' | 'whiteboard-create' | 'whiteboard-delete' | 'whiteboard-detach' | 'whiteboard-disconnect'
  | 'whiteboard-linked-doc-save' | 'whiteboard-locate' | 'whiteboard-op' | 'whiteboard-review' | 'whiteboard-slides';

async function runBoardCommand(type: BoardCommandType, payload: Record<string, unknown>): Promise<BoardCommandOutcome> {
  try {
    const reply = await sendControlRequest(type, payload, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS });
    if (!isWhiteboardResult(reply)) return { ok: false, error: 'The server answered with something other than a whiteboard reply.', isConflict: false };
    if (!reply.ok) return { ok: false, error: reply.error ?? 'The server refused the change.', isConflict: reply.isConflict === true };
    return { ok: true, reply };
  } catch (reason) {
    return { ok: false, error: requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS), isConflict: false };
  }
}

export function boardSummariesOf(): readonly BoardSummary[] {
  return boardSummaries;
}

export function boardLinkTargetOf(url: string): BoardLinkTarget | null {
  return boardLinkTargetOfUrl(url, location.host, (boardId) => boardSummaries.some((summary) => summary.id === boardId));
}

export function onBoardListChanged(listener: () => void): () => void {
  listListeners.push(listener);
  return () => {
    const index = listListeners.indexOf(listener);
    if (index >= 0) listListeners.splice(index, 1);
  };
}

export function onBoardChanged(listener: BoardListener): void {
  boardListeners.push(listener);
}

function indexBoardsBySession(): void {
  const index = new Map<string, BoardSummary[]>();
  for (const summary of boardSummaries) {
    for (const sessionId of summary.connectedSessionIds) {
      const sessionBoards = index.get(sessionId);
      if (sessionBoards) {
        sessionBoards.push(summary);
        continue;
      }
      index.set(sessionId, [summary]);
    }
  }
  boardsBySessionId = index;
}

function indexBoardsByProject(projectBoardIds: ReadonlySet<string>): void {
  boardByProject = new Map(boardSummaries.flatMap((summary) => (summary.project !== null && projectBoardIds.has(summary.id) ? [[summary.project, summary] as const] : [])));
}

export function applyWhiteboardsSnapshot(message: ServerMessageOf<'whiteboards-snapshot'>): void {
  boardSummaries = [...message.boards].sort((left, right) => right.updatedAt - left.updatedAt);
  indexBoardsBySession();
  indexBoardsByProject(new Set(message.projectBoardIds));
  notifyList();
}

export function applyWhiteboardRemoved(message: ServerMessageOf<'whiteboard-removed'>): void {
  forgetBoard(message.boardId);
}

function forgetBoard(boardId: string): void {
  const pendingDelete = pendingDeleteByBoardId.get(boardId);
  if (pendingDelete) window.clearTimeout(pendingDelete.timer);
  pendingDeleteByBoardId.delete(boardId);
  deletingBoardIds.delete(boardId);
  boardSummaries = boardSummaries.filter((summary) => summary.id !== boardId);
  indexBoardsBySession();
  indexBoardsByProject(new Set([...boardByProject.values()].map((summary) => summary.id)));
  notifyBoard(boardId);
  notifyList();
}

export function pendingBoardDeleteStartedAt(boardId: string): number | null {
  return pendingDeleteByBoardId.get(boardId)?.startedAt ?? null;
}

export function isBoardDeleting(boardId: string): boolean {
  return deletingBoardIds.has(boardId);
}

export function beginPendingBoardDelete(boardId: string): void {
  if (pendingDeleteByBoardId.has(boardId) || deletingBoardIds.has(boardId)) return;
  const timer = window.setTimeout(() => void finishPendingBoardDelete(boardId), SESSION_CLOSE_UNDO_WINDOW_MS);
  pendingDeleteByBoardId.set(boardId, { timer, startedAt: performance.now() });
  notifyList();
}

export function undoPendingBoardDelete(boardId: string): void {
  const pendingDelete = pendingDeleteByBoardId.get(boardId);
  if (!pendingDelete) return;
  window.clearTimeout(pendingDelete.timer);
  pendingDeleteByBoardId.delete(boardId);
  notifyList();
}

async function finishPendingBoardDelete(boardId: string): Promise<void> {
  if (!pendingDeleteByBoardId.delete(boardId)) return;
  deletingBoardIds.add(boardId);
  notifyList();
  const boardTitle = boardSummaries.find((summary) => summary.id === boardId)?.title;
  const boardName = boardTitle === undefined ? 'The board' : `"${boardTitle}"`;
  const outcome = await deleteBoard(boardId);
  if (outcome.ok) return forgetBoard(boardId);
  deletingBoardIds.delete(boardId);
  notifyList();
  reportHeaderError({ source: 'Delete board', message: outcome.error === ANSWER_UNKNOWN_TEXT ? outcome.error : `${boardName} was not deleted: ${outcome.error}` });
}

export async function createBoard(title: string, project?: string | null): Promise<{ ok: true; boardId: string } | { ok: false; error: string }> {
  const outcome = await runBoardCommand('whiteboard-create', project ? { title, project } : { title });
  if (!outcome.ok) return outcome;
  const boardId = outcome.reply.summary?.id;
  if (!boardId) return { ok: false, error: 'The server created no board.' };
  return { ok: true, boardId };
}

export async function sendBoardOps(boardId: string, ops: readonly OperatorOp[], expected?: DiffBefore): Promise<{ ok: true; patch: WhiteboardPatch | null } | { ok: false; error: string }> {
  const outcome = await runBoardCommand('whiteboard-op', { boardId, ops, expected });
  return outcome.ok ? { ok: true, patch: outcome.reply.patch ?? null } : outcome;
}

export async function saveLinkedBoardDoc(boardId: string, boxId: string, text: string, baseAsset: string): Promise<{ ok: true; patch: WhiteboardPatch | null; savedMedia: BoxMedia } | { ok: false; error: string; isConflict: boolean }> {
  const outcome = await runBoardCommand('whiteboard-linked-doc-save', { boardId, boxId, text, baseAsset });
  if (!outcome.ok) return outcome;
  const { savedMedia } = outcome.reply;
  if (!savedMedia) return { ok: false, error: 'The server saved the file but did not return the card.', isConflict: false };
  return { ok: true, patch: outcome.reply.patch ?? null, savedMedia };
}

export async function uploadBoardMedia(file: File): Promise<{ ok: true; media: BoxMedia } | { ok: false; error: string }> {
  const headers: Record<string, string> = { 'x-glimmervoid-upload-name': encodeURIComponent(file.name) };
  if (file.type) headers['content-type'] = file.type;
  const response = await fetch(WHITEBOARD_ASSET_ROUTE, { method: 'POST', body: file, headers }).catch(() => null);
  if (!response) return { ok: false, error: `${file.name} was not added because the server did not answer` };
  const reply: unknown = await response.json().catch(() => null);
  const stored = BoardMediaUploadReply.safeParse(reply);
  if (stored.success) return { ok: true, media: stored.data.media };
  const error = reply && typeof reply === 'object' && 'error' in reply && typeof reply.error === 'string' ? reply.error : `${file.name} was not added (HTTP ${response.status})`;
  return { ok: false, error };
}

export async function importBoardFile(file: File): Promise<{ ok: true; boardId: string } | { ok: false; error: string }> {
  const response = await fetch(WHITEBOARD_FILE_ROUTE, { method: 'POST', body: file, headers: { 'content-type': 'application/gzip' } }).catch(() => null);
  if (!response) return { ok: false, error: `${file.name} was not imported because the server did not answer` };
  const reply: unknown = await response.json().catch(() => null);
  const imported = BoardFileImportReply.safeParse(reply);
  if (imported.success) return { ok: true, boardId: imported.data.board.id };
  const error = reply && typeof reply === 'object' && 'error' in reply && typeof reply.error === 'string' ? reply.error : `${file.name} was not imported (HTTP ${response.status})`;
  return { ok: false, error };
}

export async function deleteBoard(boardId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const outcome = await runBoardCommand('whiteboard-delete', { boardId });
  return outcome.ok ? { ok: true } : outcome;
}

export async function connectSessionToBoard(boardId: string, sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const outcome = await runBoardCommand('whiteboard-connect', { boardId, sessionId });
  return outcome.ok ? { ok: true } : outcome;
}

export async function disconnectSessionFromBoard(boardId: string, sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const outcome = await runBoardCommand('whiteboard-disconnect', { boardId, sessionId });
  return outcome.ok ? { ok: true } : outcome;
}

export async function detachBoardFromSession(boardId: string, sessionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const outcome = await runBoardCommand('whiteboard-detach', { boardId, sessionId });
  return outcome.ok ? { ok: true } : outcome;
}

export async function requestBoardReview(boardId: string): Promise<{ ok: true; review: BoardReview } | { ok: false; error: string }> {
  const outcome = await runBoardCommand('whiteboard-review', { boardId });
  if (!outcome.ok) return outcome;
  return outcome.reply.review ? { ok: true, review: outcome.reply.review } : { ok: false, error: 'Glimmervoid did not return the board review.' };
}

export async function requestBoardSlides(boardId: string): Promise<{ ok: true; slides: SlideChain } | { ok: false; error: string }> {
  const outcome = await runBoardCommand('whiteboard-slides', { boardId });
  if (!outcome.ok) return outcome;
  return outcome.reply.slides ? { ok: true, slides: outcome.reply.slides } : { ok: false, error: 'Glimmervoid did not return the board slides.' };
}

export async function locateBoardBoxes(boardId: string, boxIds: readonly string[]): Promise<LocatedBoxes> {
  if (boxIds.length === 0) return [];
  const outcome = await runBoardCommand('whiteboard-locate', { boardId, boxIds });
  return outcome.ok ? outcome.reply.located ?? [] : [];
}

let openInReview: ((sessionId: string, openPath: string) => void) | null = null;

export function setOpenInReview(callback: (sessionId: string, openPath: string) => void): void {
  openInReview = callback;
}

export function openFileInReview(sessionId: string, openPath: string): void {
  openInReview?.(sessionId, openPath);
}

export function boardIdOfProject(project: string): string | null {
  const boardId = boardByProject.get(project)?.id ?? null;
  return boardId !== null && deletingBoardIds.has(boardId) ? null : boardId;
}

export function projectsWithActiveBoard(): string[] {
  return [...boardByProject].flatMap(([project, board]) => (board.isArchived || deletingBoardIds.has(board.id) ? [] : [project]));
}

export function boardsConnectedTo(sessionId: string): readonly BoardSummary[] {
  return boardsBySessionId.get(sessionId) ?? [];
}

interface OpenBoardRequest {
  boardId: string;
  sessionId: string | null;
}

let pendingOpenRequest: OpenBoardRequest | null = null;

export function requestOpenBoard(boardId: string, sessionId: string | null): void {
  pendingOpenRequest = { boardId, sessionId };
}

interface BoardFocus {
  boardId: string;
  boxes: LocatedBoxes;
}

let pendingBoardFocus: BoardFocus | null = null;
const boardFocusListeners: (() => void)[] = [];

export function requestBoardFocus(focus: BoardFocus): void {
  pendingBoardFocus = focus;
  for (const listener of boardFocusListeners) listener();
}

export function onBoardFocusRequested(listener: () => void): void {
  boardFocusListeners.push(listener);
}

export function takeBoardFocusFor(boardId: string): LocatedBoxes | null {
  if (pendingBoardFocus?.boardId !== boardId) return null;
  const { boxes } = pendingBoardFocus;
  pendingBoardFocus = null;
  return boxes;
}

export function takeOpenBoardRequest(): OpenBoardRequest | null {
  const request = pendingOpenRequest;
  pendingOpenRequest = null;
  return request;
}
