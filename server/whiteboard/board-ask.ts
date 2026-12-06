import { randomBytes } from 'node:crypto';
import { BoardAsk, Op, WHITEBOARD_LIMITS } from '../../shared/contracts/whiteboard.ts';
import type { Board } from '../../shared/contracts/whiteboard.ts';
import { isRecommendedOptionLabel } from '../../shared/question-answer-text.ts';
import { OPERATOR_AUTHOR } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { Author } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { WhiteboardPort } from './whiteboard-wiring.ts';
import type { OpenBoardAsk } from '../../shared/contracts/control/board-session-messages.ts';
import type { PostedQuestions } from '../../session/session-driver-asks.ts';
import type { TriageAction } from '../core/director-core.ts';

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

type PostedAskCards = { boardId: string; sessionId: string; askIds: readonly string[]; questions: readonly string[]; raisesNote: boolean };
type OperatorAnswered = { boardId: string; sessionId: string; question: string; answer: string };
type TriageOutcome = { waitingAskIds: string[]; answered: { askId: string; question: string; answer: string }[] };

const DIRECTOR_AUTHOR: Author = Object.freeze({ id: 'director', name: 'Director' });

const KEEP_WORKING_NOTE = 'the operator sees the question as a card on the code map; keep working on what does not depend on the answer, which arrives as a later message';

interface BoardAskDeps {
  boards: AskBoards;
  mapOf: (repoDir: string, sessionId: string, paths: readonly string[]) => Promise<MapLookup>;
  sendToSession: (sessionId: string, text: string) => Sent;
  sessionNameOf: (sessionId: string) => string | null;
  onPosted?: (posted: PostedAskCards) => void;
  onAnswered?: (answered: OperatorAnswered) => void;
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

function askedQuestionOf(ask: BoardAsk): string {
  return ask.askedQuestion ?? ask.question;
}

function askAnswerText(ask: BoardAsk, question: string, answer: string): string {
  if (ask.directorAnswer !== null) return `The operator changed the answer to your board question "${question}": ${answer}`;
  return `Answer to your board question "${question}": ${answer}`;
}

function askersOf(ask: BoardAsk): { sessionId: string; question: string }[] {
  const askers = [{ sessionId: ask.sessionId, question: askedQuestionOf(ask) }, ...ask.alsoAskedBy];
  return askers.filter((asker, index) => askers.findIndex((earlier) => isSameAsker(earlier, asker)) === index);
}

function isSameAsker(left: { sessionId: string; question: string }, right: { sessionId: string; question: string }): boolean {
  return left.sessionId === right.sessionId && left.question === right.question;
}

function withoutAskers(ask: BoardAsk, leavingSessionIds: ReadonlySet<string>): BoardAsk | null {
  const [owner, ...others] = askersOf(ask).filter((asker) => !leavingSessionIds.has(asker.sessionId));
  if (owner === undefined) return null;
  return { ...ask, sessionId: owner.sessionId, askedQuestion: owner.question === ask.question ? null : owner.question, alsoAskedBy: others };
}

function directorAnswerText(ask: BoardAsk, answer: string, source: string): string {
  return `Answer to your board question "${askedQuestionOf(ask)}": ${answer} (answered by the Studio Director from ${source}; the operator may still change it, which reaches you as a later message)`;
}

function recommendedFirst(options: readonly string[]): string[] {
  return [...options.filter((option) => isRecommendedOptionLabel(option)), ...options.filter((option) => !isRecommendedOptionLabel(option))];
}

function shownAskOf(ask: BoardAsk, action: Extract<TriageAction, { kind: 'show' }>): BoardAsk {
  const question = action.question ?? ask.question;
  return { ...ask, question, askedQuestion: question === ask.question ? ask.askedQuestion : askedQuestionOf(ask), options: recommendedFirst(ask.options), meanwhile: action.meanwhile ?? ask.meanwhile };
}

function setAskOp(askId: string, ask: BoardAsk): Op {
  return Op.parse({ op: 'set', id: askId, fields: { ask, title: ask.question.slice(0, WHITEBOARD_LIMITS.title), lines: ask.options.map((option) => ({ text: option, style: 'item' })), height: askCardHeightOf(ask) } });
}

function askOf(board: Board | null, askBoxId: string): BoardAsk | null {
  const element = board?.elements.get(askBoxId);
  if (element?.kind !== 'box') return null;
  return element.ask;
}

function createBoardAsks({ boards, mapOf, sendToSession, sessionNameOf, onPosted, onAnswered }: BoardAskDeps) {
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
    const ops = requests.flatMap((request, index) => askBoxOps(askIds[index], place.aboutBoxId, BoardAsk.parse({ sessionId: session.id, question: request.question, options: [...request.options] })));
    const reply = await boards.putAsks(place.boardId, ops, author);
    if (!reply.body.ok) return { ok: false, status: reply.status, error: reply.body.error };
    return { ok: true, askIds };
  }

  async function ask(session: AskingSession, request: AskRequest & { about?: string }): Promise<AskReply> {
    const place = await placeOf(session, request.about);
    if (!place.ok) return refused(place.status, place.error);
    const put = await putAskCards(session, place, [request]);
    if (!put.ok) return refused(put.status, put.error);
    onPosted?.({ boardId: place.boardId, sessionId: session.id, askIds: put.askIds, questions: [request.question], raisesNote: false });
    return { status: 200, body: { ok: true, boardId: place.boardId, ask: put.askIds[0], note: KEEP_WORKING_NOTE } };
  }

  async function postMany(session: AskingSession, requests: readonly AskRequest[], answered: AbortSignal): Promise<PostedQuestions> {
    const place = await placeOf(session, undefined);
    if (!place.ok) return { ok: false, reason: place.error };
    if (answered.aborted) return { ok: false, reason: 'withdrawn' };
    const put = await putAskCards(session, place, requests).catch((error: unknown) => ({ ok: false as const, status: 400, error: error instanceof Error ? error.message : String(error) }));
    if (!put.ok) return { ok: false, reason: put.error };
    if (!answered.aborted) {
      onPosted?.({ boardId: place.boardId, sessionId: session.id, askIds: put.askIds, questions: requests.map((request) => request.question), raisesNote: true });
      return { ok: true, askIds: put.askIds };
    }
    await boards.putAsks(place.boardId, put.askIds.map((askId) => ({ op: 'remove', id: askId })), OPERATOR_AUTHOR);
    return { ok: false, reason: 'withdrawn' };
  }

  async function openAsksOf(boardId: string): Promise<OpenBoardAsk[]> {
    return (await boards.openAsksOf(boardId)).map((shown) => ({
      ...shown,
      askerName: sessionNameOf(shown.ask.sessionId),
      alsoAskedByNames: shown.ask.alsoAskedBy.flatMap((also) => sessionNameOf(also.sessionId) ?? []),
      askerSessionIds: askersOf(shown.ask).map((asker) => asker.sessionId),
    }));
  }

  async function removeCard(boardId: string, askBoxId: string, failurePrefix: string): Promise<AnswerOutcome> {
    const removed = await boards.putAsks(boardId, [{ op: 'remove', id: askBoxId }], OPERATOR_AUTHOR);
    if (!removed.body.ok) return { ok: false, error: `${failurePrefix}: ${removed.body.error}` };
    return { ok: true };
  }

  const askWritesByBoardId = new Map<string, Promise<unknown>>();

  function oneAtATimeOn<T>(boardId: string, write: () => Promise<T>): Promise<T> {
    const written = (askWritesByBoardId.get(boardId) ?? Promise.resolve()).then(write, write);
    const settled = written.catch(() => {});
    askWritesByBoardId.set(boardId, settled);
    void settled.then(() => {
      if (askWritesByBoardId.get(boardId) === settled) askWritesByBoardId.delete(boardId);
    });
    return written;
  }

  function answer(boardId: string, askBoxId: string, answerText: string): Promise<AnswerOutcome> {
    return oneAtATimeOn(boardId, () => answerNow(boardId, askBoxId, answerText));
  }

  function applyTriage(boardId: string, actions: readonly TriageAction[]): Promise<TriageOutcome> {
    return oneAtATimeOn(boardId, () => applyTriageNow(boardId, actions));
  }

  async function keepCardForMissed(boardId: string, askBoxId: string, boardAsk: BoardAsk, reachedSessionIds: ReadonlySet<string>, error: string): Promise<AnswerOutcome> {
    const missedAsk = withoutAskers(boardAsk, reachedSessionIds);
    if (missedAsk === null || reachedSessionIds.size === 0) return { ok: false, error };
    await boards.putAsks(boardId, [setAskOp(askBoxId, missedAsk)], OPERATOR_AUTHOR);
    return { ok: false, error: `The answer reached some askers, and the card stays for the rest: ${error}` };
  }

  async function answerNow(boardId: string, askBoxId: string, answerText: string): Promise<AnswerOutcome> {
    const boardAsk = askOf(await boards.boardOf(boardId), askBoxId);
    if (boardAsk === null) return { ok: false, error: 'That question is no longer on the board.' };
    if (boardAsk.directorAnswer?.text === answerText) return removeCard(boardId, askBoxId, 'The question stayed on the board');
    const sends = askersOf(boardAsk).map((asker) => ({ asker, sent: sendToSession(asker.sessionId, askAnswerText(boardAsk, asker.question, answerText)) }));
    const reached = sends.filter(({ sent }) => sent.ok);
    for (const { asker } of reached) onAnswered?.({ boardId, sessionId: asker.sessionId, question: asker.question, answer: answerText });
    const missed = sends.find(({ sent }) => !sent.ok)?.sent;
    if (missed !== undefined && !missed.ok) return keepCardForMissed(boardId, askBoxId, boardAsk, new Set(reached.map(({ asker }) => asker.sessionId)), missed.error);
    return removeCard(boardId, askBoxId, 'The answer was sent, but the question stayed on the board');
  }

  async function asksOf(boardId: string, askIds: readonly string[]): Promise<{ askId: string; ask: BoardAsk }[]> {
    const board = await boards.boardOf(boardId);
    return askIds.flatMap((askId) => {
      const boardAsk = askOf(board, askId);
      return boardAsk === null ? [] : [{ askId, ask: boardAsk }];
    });
  }

  async function applyTriageNow(boardId: string, actions: readonly TriageAction[]): Promise<TriageOutcome> {
    const board = await boards.boardOf(boardId);
    const ops: Op[] = [];
    const answers: { askId: string; boardAsk: BoardAsk; text: string; source: string }[] = [];
    const waitingAskIds: string[] = [];
    const mergedAskById = new Map<string, BoardAsk>();
    for (const action of actions) {
      const boardAsk = askOf(board, action.askId);
      if (boardAsk === null || boardAsk.directorAnswer !== null) continue;
      if (action.kind === 'merge') {
        const kept = mergedAskById.get(action.intoAskId) ?? askOf(board, action.intoAskId);
        const canMerge = kept !== null && kept.directorAnswer === null && kept.alsoAskedBy.length < WHITEBOARD_LIMITS.askAlsoAskedBy;
        if (canMerge) {
          const keptAskers = askersOf(kept);
          const newAskers = askersOf(boardAsk).filter((asker) => !keptAskers.some((keptAsker) => isSameAsker(keptAsker, asker)));
          mergedAskById.set(action.intoAskId, { ...kept, alsoAskedBy: [...kept.alsoAskedBy, ...newAskers].slice(0, WHITEBOARD_LIMITS.askAlsoAskedBy) });
          ops.push({ op: 'remove', id: action.askId });
          continue;
        }
        ops.push(setAskOp(action.askId, shownAskOf(boardAsk, { askId: action.askId, kind: 'show', question: null, meanwhile: null })));
        waitingAskIds.push(action.askId);
        continue;
      }
      if (action.kind === 'answer') {
        ops.push(setAskOp(action.askId, { ...boardAsk, options: recommendedFirst(boardAsk.options), directorAnswer: { text: action.text, source: action.source } }));
        answers.push({ askId: action.askId, boardAsk, text: action.text, source: action.source });
        continue;
      }
      ops.push(setAskOp(action.askId, shownAskOf(boardAsk, action)));
      waitingAskIds.push(action.askId);
    }
    for (const [keptAskId, kept] of mergedAskById) ops.push(setAskOp(keptAskId, kept));
    if (ops.length === 0) return { waitingAskIds, answered: [] };
    const reply = await boards.putAsks(boardId, ops, DIRECTOR_AUTHOR);
    if (!reply.body.ok) return { waitingAskIds: actions.flatMap((action) => (askOf(board, action.askId) === null ? [] : [action.askId])), answered: [] };
    const outcome: TriageOutcome = { waitingAskIds, answered: [] };
    for (const answer of answers) {
      const isSent = sendToSession(answer.boardAsk.sessionId, directorAnswerText(answer.boardAsk, answer.text, answer.source)).ok;
      if (!isSent) {
        outcome.waitingAskIds.push(answer.askId);
        continue;
      }
      outcome.answered.push({ askId: answer.askId, question: askedQuestionOf(answer.boardAsk), answer: answer.text });
    }
    return outcome;
  }

  async function waitingQuestionsOf(session: AskingSession): Promise<{ boardId: string; questions: { askId: string; question: string }[] } | null> {
    const lookup = await mapOf(session.path, session.id, []);
    if (!lookup.ok || lookup.boardId === null) return null;
    const questions = (await boards.openAsksOf(lookup.boardId)).filter(({ ask }) => ask.directorAnswer === null).flatMap(({ askBoxId, ask }) => askersOf(ask).flatMap((asker) => (asker.sessionId === session.id ? [{ askId: askBoxId, question: asker.question }] : [])));
    return { boardId: lookup.boardId, questions };
  }

  function withoutAskerOp(askBoxId: string, ask: BoardAsk, sessionId: string): Op | null {
    if (ask.directorAnswer !== null || !askersOf(ask).some((asker) => asker.sessionId === sessionId)) return null;
    const remainingAsk = withoutAskers(ask, new Set([sessionId]));
    return remainingAsk === null ? { op: 'remove', id: askBoxId } : setAskOp(askBoxId, remainingAsk);
  }

  function withdrawAsker(boardId: string, askBoxId: string, sessionId: string): Promise<boolean> {
    return oneAtATimeOn(boardId, async () => {
      const boardAsk = askOf(await boards.boardOf(boardId), askBoxId);
      const op = boardAsk === null ? null : withoutAskerOp(askBoxId, boardAsk, sessionId);
      if (op === null) return false;
      return (await boards.putAsks(boardId, [op], DIRECTOR_AUTHOR)).body.ok;
    });
  }

  return { ask, postMany, answer, openAsksOf, asksOf, applyTriage, waitingQuestionsOf, withdrawAsker };
}

type BoardAsks = ReturnType<typeof createBoardAsks>;

export { createBoardAsks };
export type { BoardAsks, PostedAskCards };
