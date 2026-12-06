import { randomBytes } from 'node:crypto';
import { Op, WHITEBOARD_LIMITS } from '../../shared/contracts/whiteboard.ts';
import type { Board, BoardAsk } from '../../shared/contracts/whiteboard.ts';
import { isRecommendedOptionLabel } from '../../shared/question-answer-text.ts';
import { OPERATOR_AUTHOR } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { Author } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { WhiteboardPort } from './whiteboard-wiring.ts';
import type { OpenBoardAsk } from '../../shared/contracts/control/board-session-messages.ts';
import type { PostedQuestions } from '../../session/session-driver-asks.ts';

type AskBoards = Pick<WhiteboardPort, 'putAsks' | 'boardOf' | 'openAsksOf'>;

interface AskingSession {
  id: string;
  name: string;
  path: string;
}

type MapLookup = { ok: true; boardId: string | null; boxIdByPath: Record<string, string> } | { ok: false; error: string };
type Sent = { ok: true } | { ok: false; error: string };
type AskReply = { status: number; body: { ok: true; boardId: string; ask: string; note: string } | { ok: false; error: string } };
type AnswerOutcome = { ok: true } | { ok: false; error: string };
type AskPlace = { ok: true; boardId: string; aboutBoxId: string | null } | { ok: false; status: number; error: string };
type AskRequest = { question: string; options: readonly string[] };

const KEEP_WORKING_NOTE = 'the operator sees the question as a card on the code map; keep working on what does not depend on the answer, which arrives as a later message';

interface BoardAskDeps {
  boards: AskBoards;
  mapOf: (repoDir: string, sessionId: string, paths: readonly string[]) => Promise<MapLookup>;
  sendToSession: (sessionId: string, text: string) => Sent;
  sessionNameOf: (sessionId: string) => string | null;
}

const ASK_ID_PREFIX = 'ask-';
const ASK_ID_BYTES = 4;
const ASK_CARD_WIDTH = 360;
const ASK_CARD_CHROME_HEIGHT = 26;
const ASK_CARD_META_HEIGHT = 26;
const ASK_CARD_LINE_HEIGHT = 21;
const ASK_CARD_GAP = 8;
const ASK_OPTION_GAP = 6;
const ASK_OPTION_CHROME_HEIGHT = 22;
const ASK_ANSWER_ROW_HEIGHT = 43;
const ASK_STATUS_ROW_HEIGHT = 26;
const ASK_CHAR_WIDTH = 8.4;
const ASK_HEADING_WIDTH = 330;
const ASK_RECOMMENDED_LABEL_WIDTH = 210;
const ASK_OPTION_LABEL_WIDTH = 290;

function newAskId(): string {
  return `${ASK_ID_PREFIX}${randomBytes(ASK_ID_BYTES).toString('hex')}`;
}

function refused(status: number, error: string): AskReply {
  return { status, body: { ok: false, error } };
}

function wrappedLineCount(text: string, widthPx: number): number {
  return Math.max(1, Math.ceil((text.length * ASK_CHAR_WIDTH) / widthPx));
}

function askCardHeightOf(ask: BoardAsk): number {
  const headingHeight = wrappedLineCount(ask.question, ASK_HEADING_WIDTH) * ASK_CARD_LINE_HEIGHT;
  const optionHeights = ask.options.map((option) => ASK_OPTION_CHROME_HEIGHT + ASK_CARD_LINE_HEIGHT * wrappedLineCount(option, isRecommendedOptionLabel(option) ? ASK_RECOMMENDED_LABEL_WIDTH : ASK_OPTION_LABEL_WIDTH));
  const optionsHeight = optionHeights.reduce((total, height) => total + height + ASK_OPTION_GAP, 0) + (optionHeights.length > 0 ? ASK_CARD_GAP - ASK_OPTION_GAP : 0);
  return ASK_CARD_CHROME_HEIGHT + ASK_CARD_META_HEIGHT + headingHeight + ASK_CARD_GAP + optionsHeight + ASK_ANSWER_ROW_HEIGHT + ASK_STATUS_ROW_HEIGHT;
}

function askBoxOps(askId: string, aboutBoxId: string | null, ask: BoardAsk): Op[] {
  const lines = ask.options.map((option) => ({ text: option, style: 'item' }));
  const card = Op.parse({ op: 'add', element: { kind: 'box', id: askId, shape: 'note', title: ask.question.slice(0, WHITEBOARD_LIMITS.title), lines, ask, width: ASK_CARD_WIDTH, height: askCardHeightOf(ask), place: 'aside' } });
  if (aboutBoxId === null) return [card];
  return [card, Op.parse({ op: 'add', element: { kind: 'wire', id: `${askId}-about`, from: askId, to: aboutBoxId, dashed: true } })];
}

function askAnswerText(ask: BoardAsk, answer: string): string {
  return `Answer to your board question "${ask.question}": ${answer}`;
}

function askOf(board: Board | null, askBoxId: string): BoardAsk | null {
  const element = board?.elements.get(askBoxId);
  if (element?.kind !== 'box') return null;
  return element.ask;
}

function createBoardAsks({ boards, mapOf, sendToSession, sessionNameOf }: BoardAskDeps) {
  async function placeOf(session: AskingSession, about: string | undefined): Promise<AskPlace> {
    const lookup = await mapOf(session.path, session.id, about === undefined ? [] : [about]);
    if (!lookup.ok) return { ok: false, status: 409, error: `ask goes on the code map, and ${lookup.error}` };
    if (lookup.boardId === null) return { ok: false, status: 409, error: 'ask goes on the code map, and this repo has no map board yet' };
    if (about === undefined) return { ok: true, boardId: lookup.boardId, aboutBoxId: null };
    const board = await boards.boardOf(lookup.boardId);
    if (board === null) return { ok: false, status: 404, error: 'the code map board is gone' };
    const aboutBoxId = board.elements.get(about)?.kind === 'box' ? about : lookup.boxIdByPath[about] ?? null;
    if (aboutBoxId === null || board.elements.get(aboutBoxId)?.kind !== 'box') return { ok: false, status: 400, error: `about names no box on the code map: ${about}` };
    return { ok: true, boardId: lookup.boardId, aboutBoxId };
  }

  async function putAskCards(session: AskingSession, place: { boardId: string; aboutBoxId: string | null }, requests: readonly AskRequest[]): Promise<{ ok: true; askIds: string[] } | { ok: false; status: number; error: string }> {
    const askIds = requests.map(() => newAskId());
    const author: Author = { id: session.id, name: session.name };
    const ops = requests.flatMap((request, index) => askBoxOps(askIds[index], place.aboutBoxId, { sessionId: session.id, question: request.question, options: [...request.options] }));
    const reply = await boards.putAsks(place.boardId, ops, author);
    if (!reply.body.ok) return { ok: false, status: reply.status, error: reply.body.error };
    return { ok: true, askIds };
  }

  async function ask(session: AskingSession, request: AskRequest & { about?: string }): Promise<AskReply> {
    const place = await placeOf(session, request.about);
    if (!place.ok) return refused(place.status, place.error);
    const put = await putAskCards(session, place, [request]);
    if (!put.ok) return refused(put.status, put.error);
    return { status: 200, body: { ok: true, boardId: place.boardId, ask: put.askIds[0], note: KEEP_WORKING_NOTE } };
  }

  async function postMany(session: AskingSession, requests: readonly AskRequest[], answered: AbortSignal): Promise<PostedQuestions> {
    const place = await placeOf(session, undefined);
    if (!place.ok) return { ok: false, reason: place.error };
    if (answered.aborted) return { ok: false, reason: 'withdrawn' };
    const put = await putAskCards(session, place, requests).catch((error: unknown) => ({ ok: false as const, status: 400, error: error instanceof Error ? error.message : String(error) }));
    if (!put.ok) return { ok: false, reason: put.error };
    if (!answered.aborted) return { ok: true, askIds: put.askIds };
    await boards.putAsks(place.boardId, put.askIds.map((askId) => ({ op: 'remove', id: askId })), OPERATOR_AUTHOR);
    return { ok: false, reason: 'withdrawn' };
  }

  async function openAsksOf(boardId: string): Promise<OpenBoardAsk[]> {
    return (await boards.openAsksOf(boardId)).map((shown) => ({ ...shown, askerName: sessionNameOf(shown.ask.sessionId) }));
  }

  async function answer(boardId: string, askBoxId: string, answerText: string): Promise<AnswerOutcome> {
    const boardAsk = askOf(await boards.boardOf(boardId), askBoxId);
    if (boardAsk === null) return { ok: false, error: 'That question is no longer on the board.' };
    const sent = sendToSession(boardAsk.sessionId, askAnswerText(boardAsk, answerText));
    if (!sent.ok) return sent;
    const removed = await boards.putAsks(boardId, [{ op: 'remove', id: askBoxId }], OPERATOR_AUTHOR);
    if (!removed.body.ok) return { ok: false, error: `The answer was sent, but the question stayed on the board: ${removed.body.error}` };
    return { ok: true };
  }

  return { ask, postMany, answer, openAsksOf };
}

type BoardAsks = ReturnType<typeof createBoardAsks>;

export { createBoardAsks };
export type { BoardAsks };
