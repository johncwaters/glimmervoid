import crypto from 'node:crypto';
import { branchParentIdOf } from '../../shared/parent-link.ts';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Session } from '../../session/sessions.ts';
import { DEFAULT_MODELS } from '../../shared/contracts/agent-models.ts';
import { DirectorDigestState } from '../../shared/contracts/director-digests.ts';
import type { DirectorDigest } from '../../shared/contracts/director-digests.ts';
import { clock } from '../../shared/clock.ts';
import { errorMessage } from '../../shared/text.ts';
import {
  DIRECTOR_PROMPT_FILE, DIRECTOR_REPLY_MAX_CHARS, DIRECTOR_RESULT_FILE, buildDirectorPrompt, directorPayloadOf, directorTurnOf,
  buildProgressPrompt, buildTriagePrompt, answeredMessageOf, directorVerdictsOf, earlierAnswersOf, isRiskyAsk, parseTriage, settledAskIdsOf, settledMessageOf, triagePayloadOf, withAnsweredQuestion, fallbackVerdictOf, hasReply, isProgressShaped, isSessionFlagged, latestNotesOf, leftoverDirectorCardOps, misfitMessageOf, parseDirectorVerdict,
  parseProgressAnswer, planStepsOf, progressAnswersOf, progressPayloadOf, withDirectorDigest, withFinalReply, withProgressAnswer,
} from '../core/director-core.ts';
import type { DirectorTurn, TriageAction, WaitingQuestion } from '../core/director-core.ts';
import type { BoardAsk } from '../../shared/contracts/whiteboard.ts';
import type { AnsweredQuestion } from '../../shared/contracts/director-digests.ts';
import type { UntrustedPayload } from '../../shared/contracts/untrusted-payload.ts';
import { createJsonStateStore } from '../json-file.ts';
import { readLaneResultFile } from '../lanes/lane-spawn.ts';
import type { LaneSpawn } from '../lanes/lane-spawn.ts';
import { writeUntrustedPayload } from '../lanes/untrusted-payload.ts';
import type { TracePage, TracePageRequest } from '../trace-wiring.ts';
import type { WhiteboardPort } from '../whiteboard/whiteboard-wiring.ts';

const STUDIO_DIRECTOR_EFFORT = 'low';

const DIRECTOR_LANE_TOOLS = Object.freeze(['Read', 'Write']);
const DIRECTOR_AUTHOR = Object.freeze({ id: 'director', name: 'Director' });
const BOOTSTRAP_PROMPT = `Read ${DIRECTOR_PROMPT_FILE} and follow its instructions`;
const DIRECTOR_TIMEOUT_MS = 120_000;
const PROGRESS_DEADLINE_MS = 90_000;
const TRIAGE_DEADLINE_MS = 120_000;
const DIRECTOR_SETTLE_MS = 5_000;
const SETTLE_REARMS_MAX = 6;
const MAX_TRACE_PAGES = 8;

interface QuestionAnswered {
  boardId: string;
  asker: { id: string; name: string; isBranch: boolean };
  question: string;
  answer: string;
  answeredBy: AnsweredQuestion['answeredBy'];
}

interface AskTriagePort {
  asksOf: (boardId: string, askIds: readonly string[]) => Promise<{ askId: string; ask: BoardAsk }[]>;
  openAsksOf: (boardId: string) => Promise<readonly { askBoxId: string; ask: BoardAsk }[]>;
  waitingQuestionsOf: (sessionId: string) => Promise<{ boardId: string; questions: WaitingQuestion[] } | null>;
  withdrawAsker: (boardId: string, askId: string, sessionId: string) => Promise<boolean>;
  applyTriage: (boardId: string, actions: readonly TriageAction[]) => Promise<{ waitingAskIds: string[]; answered: { askId: string; question: string; answer: string }[] }>;
}

interface PostedAsks {
  boardId: string;
  asker: { id: string; name: string; path: string; isBranch: boolean };
  askIds: readonly string[];
}

interface DirectorDeps {
  spawnLane: LaneSpawn;
  drainTrace: (sessionId: string) => Promise<void>;
  readTracePage: (sessionId: string, request: TracePageRequest) => Promise<TracePage>;
  digestsPath: string | null;
  announceDigest: (sessionId: string) => void;
  tellOrchestrator: (branchId: string, text: string) => void;
  boards: Pick<WhiteboardPort, 'loaded' | 'boardOf' | 'putWithoutReadCheck' | 'snapshotMessage'>;
  questions?: AskTriagePort;
  memoryOf?: (projectPath: string) => Promise<readonly { key: string; text: string }[]>;
  settleMs?: number;
  logger?: Pick<Console, 'warn'>;
}

type DirectedSession = Pick<Session, 'id' | 'name' | 'ephemeral' | 'isStudioMain' | 'parent' | '_destroyed'>;

interface QueuedTurn {
  session: DirectedSession;
  endedAtMs: number;
  finalReply: string | null;
}

function isStudioSession(session: DirectedSession): boolean {
  return !session.ephemeral && (session.isStudioMain || branchParentIdOf(session.parent) !== null);
}

function createDirector({ spawnLane, drainTrace, readTracePage, digestsPath, announceDigest, tellOrchestrator, boards, questions, memoryOf = async () => [], settleMs = DIRECTOR_SETTLE_MS, logger = console }: DirectorDeps) {
  const queuedBySessionId = new Map<string, QueuedTurn>();
  const settlingBySessionId = new Map<string, { session: DirectedSession; endedAtMs: number; settleDeadlineMs: number; timer: ReturnType<typeof setTimeout> }>();
  const directedOpenedAtBySessionId = new Map<string, number>();
  const shutdownController = new AbortController();
  let digestState: DirectorDigestState = DirectorDigestState.parse({});
  let running: Promise<void> | null = null;
  const unsavedChanges: ((state: DirectorDigestState) => DirectorDigestState)[] = [];
  const store = createJsonStateStore({
    name: 'director digests', filePath: digestsPath,
    parse: (raw) => DirectorDigestState.safeParse(raw).data ?? null,
    adopt: (loadedState) => {
      digestState = unsavedChanges.reduce((state, applyChange) => applyChange(state), loadedState ?? DirectorDigestState.parse({}));
    },
    warn: (message, fields) => logger.warn(`[director] ${message} ${JSON.stringify(fields)}`),
  });
  void store.load();

  async function readTurn(session: DirectedSession, endedAtMs: number): Promise<DirectorTurn | null> {
    await drainTrace(session.id);
    let page = await readTracePage(session.id, { after: 0, endingAt: 'tail' });
    let records = page.records;
    for (let pageCount = 1; pageCount <= MAX_TRACE_PAGES; pageCount += 1) {
      const turn = directorTurnOf(records, endedAtMs);
      if (turn !== null || page.start === 0) return turn;
      page = await readTracePage(session.id, { after: 0, endingAt: page.start });
      records = [...page.records, ...records];
    }
    return null;
  }

  async function runLane(payload: UntrustedPayload, promptOf: (resultPath: string) => string, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-director-'));
    const resultPath = path.join(workDir, DIRECTOR_RESULT_FILE);
    try {
      await writeUntrustedPayload(workDir, payload, DIRECTOR_REPLY_MAX_CHARS);
      await fs.writeFile(path.join(workDir, DIRECTOR_PROMPT_FILE), promptOf(resultPath), 'utf8');
      if (signal.aborted) return null;
      await spawnLane({ id: `director:${crypto.randomUUID()}`, name: 'Studio director', cwd: workDir, prompt: BOOTSTRAP_PROMPT, agent: 'claude-code', model: DEFAULT_MODELS.studioDirector, effort: STUDIO_DIRECTOR_EFFORT, signal });
      if (signal.aborted) return null;
      return await readLaneResultFile(resultPath);
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  }

  async function saveDigestState(): Promise<void> {
    const keptState = digestState;
    const isSaved = await store.write(keptState, () => `${JSON.stringify(keptState, null, 2)}\n`);
    if (isSaved) unsavedChanges.length = 0;
  }

  async function loadWithUnsavedVerdicts(): Promise<void> {
    await store.load();
    if (unsavedChanges.length > 0) await saveDigestState();
  }

  async function keepChange(sessionId: string, applyChange: (state: DirectorDigestState) => DirectorDigestState): Promise<void> {
    await store.load();
    digestState = applyChange(digestState);
    unsavedChanges.push(applyChange);
    await saveDigestState();
    announceDigest(sessionId);
  }

  function keepVerdict(sessionId: string, openedAt: number, verdict: { chatLine: string | null; digest: string | null; points: string[]; fitsTask: boolean | null; misfit: string | null }): Promise<void> {
    const digest: DirectorDigest = { openedAt, ...verdict };
    return keepChange(sessionId, (state) => withDirectorDigest(state, sessionId, digest));
  }

  async function answerProgress(request: { mainSessionId: string; agents: readonly { sessionId: string; name: string }[]; question: string; boardIdOf: () => Promise<string | null> }): Promise<boolean> {
    if (shutdownController.signal.aborted || !isProgressShaped(request.question)) return false;
    const signal = AbortSignal.any([shutdownController.signal, AbortSignal.timeout(PROGRESS_DEADLINE_MS)]);
    await loadWithUnsavedVerdicts();
    const boardId = await request.boardIdOf();
    const board = boardId === null || signal.aborted ? null : await boards.boardOf(boardId);
    const context = {
      question: request.question,
      steps: board === null ? [] : planStepsOf(board),
      agents: request.agents.map((agent) => ({ name: agent.name, notes: latestNotesOf(digestState, agent.sessionId) })),
    };
    const askedAt = clock.now().getTime();
    if (signal.aborted) return false;
    const laneOutput = await runLane(progressPayloadOf(context, clock.now().toISOString()), buildProgressPrompt, signal).catch((error: unknown) => {
      logger.warn(`[director] progress question: ${errorMessage(error)}`);
      return null;
    });
    const answer = signal.aborted ? null : parseProgressAnswer(laneOutput);
    if (answer === null || signal.aborted) return false;
    await keepChange(request.mainSessionId, (state) => withProgressAnswer(state, request.mainSessionId, { askedAt, question: request.question, answer }));
    return true;
  }

  async function noteAnswered(answered: QuestionAnswered): Promise<void> {
    await keepChange(answered.asker.id, (state) => withAnsweredQuestion(state, answered.boardId, { answeredAt: clock.nowMs(), question: answered.question, answer: answered.answer, answeredBy: answered.answeredBy }));
    if (answered.asker.isBranch) tellOrchestrator(answered.asker.id, answeredMessageOf(answered.asker.name, answered.question, answered.answer, answered.answeredBy));
  }

  async function triage(posted: PostedAsks, signal: AbortSignal): Promise<string[]> {
    if (questions === undefined || signal.aborted) return [...posted.askIds];
    const shownAsks = await questions.asksOf(posted.boardId, posted.askIds);
    if (shownAsks.length === 0) return [];
    await loadWithUnsavedVerdicts();
    const board = await boards.boardOf(posted.boardId);
    const asks = shownAsks.map(({ askId, ask }) => ({ askId, askerName: posted.asker.name, question: ask.question, options: ask.options, mayAnswer: !isRiskyAsk(ask) }));
    const openAsks = (await questions.openAsksOf(posted.boardId))
      .filter(({ askBoxId, ask }) => !untriagedAskIds.has(askBoxId) && ask.directorAnswer === null)
      .map(({ askBoxId, ask }) => ({ askId: askBoxId, question: ask.question, options: ask.options, mayMerge: !isRiskyAsk(ask) && ask.alsoAskedBy.every((also) => !isRiskyAsk({ question: also.question, options: ask.options })) }));
    const context = {
      asks,
      openAsks,
      earlierAnswers: earlierAnswersOf(digestState, posted.boardId),
      memory: await memoryOf(posted.asker.path),
      steps: board === null ? [] : planStepsOf(board),
      askerNotes: latestNotesOf(digestState, posted.asker.id),
    };
    if (signal.aborted) return shownAsks.map(({ askId }) => askId);
    const laneOutput = await runLane(triagePayloadOf(context, clock.now().toISOString()), buildTriagePrompt, signal).catch((error: unknown) => {
      logger.warn(`[director] question triage for ${posted.asker.name}: ${errorMessage(error)}`);
      return null;
    });
    if (laneOutput === null || signal.aborted) return shownAsks.map(({ askId }) => askId);
    const applied = await questions.applyTriage(posted.boardId, parseTriage(laneOutput, context));
    for (const answered of applied.answered) await noteAnswered({ boardId: posted.boardId, asker: posted.asker, question: answered.question, answer: answered.answer, answeredBy: 'director' });
    return applied.waitingAskIds;
  }

  let triageChain: Promise<unknown> = Promise.resolve();
  const untriagedAskIds = new Set<string>();

  function triageAsks(posted: PostedAsks): Promise<string[]> {
    const signal = AbortSignal.any([shutdownController.signal, AbortSignal.timeout(TRIAGE_DEADLINE_MS)]);
    for (const askId of posted.askIds) untriagedAskIds.add(askId);
    const triaged = triageChain.then(() => triage(posted, signal)).catch((error: unknown) => {
      logger.warn(`[director] question triage for ${posted.asker.name}: ${errorMessage(error)}`);
      return [...posted.askIds];
    }).finally(() => {
      for (const askId of posted.askIds) untriagedAskIds.delete(askId);
    });
    triageChain = triaged;
    return triaged;
  }

  async function progressAnswersFor(sessionIds: readonly string[]) {
    await loadWithUnsavedVerdicts();
    return progressAnswersOf(digestState, sessionIds);
  }

  async function withdrawSettled(session: DirectedSession, boardId: string, settledQuestions: readonly WaitingQuestion[]): Promise<void> {
    for (const settled of settledQuestions) {
      const isWithdrawn = await questions?.withdrawAsker(boardId, settled.askId, session.id).catch(() => false);
      if (isWithdrawn && branchParentIdOf(session.parent) !== null) tellOrchestrator(session.id, settledMessageOf(session.name, settled.question));
    }
  }

  async function direct({ session, endedAtMs, finalReply }: QueuedTurn): Promise<void> {
    const tracedTurn = await readTurn(session, endedAtMs);
    const turn = tracedTurn === null ? null : withFinalReply(tracedTurn, finalReply);
    if (turn === null || !hasReply(turn) || directedOpenedAtBySessionId.get(session.id) === turn.openedAt) return;
    directedOpenedAtBySessionId.set(session.id, turn.openedAt);
    const signal = AbortSignal.any([shutdownController.signal, AbortSignal.timeout(DIRECTOR_TIMEOUT_MS)]);
    const branchBox = branchParentIdOf(session.parent) === null ? null : session.parent?.box ?? null;
    const branchTask = branchBox === null ? null : { repoName: branchBox.repoName, boxTitle: branchBox.title };
    const checksFit = branchTask !== null;
    const waiting = (await questions?.waitingQuestionsOf(session.id).catch(() => null)) ?? null;
    const waitingQuestions = waiting?.questions ?? [];
    const laneOutput = await runLane(directorPayloadOf(turn, clock.now().toISOString(), branchTask, waitingQuestions), (resultPath) => buildDirectorPrompt(resultPath, checksFit, waitingQuestions.length > 0), signal).catch((error: unknown) => {
      logger.warn(`[director] ${session.name}: ${errorMessage(error)}`);
      return null;
    });
    if (shutdownController.signal.aborted) return;
    if (waiting !== null) await withdrawSettled(session, waiting.boardId, waitingQuestions.filter((question) => settledAskIdsOf(laneOutput, waitingQuestions).includes(question.askId)));
    const parsedVerdict = parseDirectorVerdict(laneOutput, checksFit);
    if (parsedVerdict === null) logger.warn(`[director] ${session.name}: the lane returned no usable verdict, keeping the reply's first sentence`);
    const verdict = parsedVerdict ?? fallbackVerdictOf(turn);
    await store.load();
    const hasNothingToShow = verdict.chatLine === null && verdict.digest === null && verdict.misfit === null;
    const clearsFlag = verdict.fitsTask === true && isSessionFlagged(digestState, session.id);
    if (hasNothingToShow && !clearsFlag) return;
    await keepVerdict(session.id, turn.openedAt, verdict);
    if (verdict.misfit !== null && branchTask !== null && !session._destroyed) tellOrchestrator(session.id, misfitMessageOf(session.name, branchTask.repoName, verdict.misfit));
  }

  function startNext(): void {
    if (running !== null || shutdownController.signal.aborted) return;
    const [next] = queuedBySessionId.values();
    if (next === undefined) return;
    queuedBySessionId.delete(next.session.id);
    running = direct(next)
      .catch((error: unknown) => logger.warn(`[director] ${next.session.name}: ${errorMessage(error)}`))
      .finally(() => {
        running = null;
        startNext();
      });
  }

  function queueTurn(turn: QueuedTurn): void {
    queuedBySessionId.set(turn.session.id, turn);
    startNext();
  }

  function queueSettled(sessionId: string): void {
    const settling = settlingBySessionId.get(sessionId);
    if (settling === undefined) return;
    clearTimeout(settling.timer);
    settlingBySessionId.delete(sessionId);
    if (settling.session._destroyed) return;
    queueTurn({ session: settling.session, endedAtMs: settling.endedAtMs, finalReply: null });
  }

  function armSettle(session: DirectedSession, endedAtMs: number, settleDeadlineMs: number): void {
    clearTimeout(settlingBySessionId.get(session.id)?.timer);
    const waitMs = Math.max(0, Math.min(settleMs, settleDeadlineMs - clock.nowMs()));
    const timer = setTimeout(() => queueSettled(session.id), waitMs);
    timer.unref?.();
    settlingBySessionId.set(session.id, { session, endedAtMs, settleDeadlineMs, timer });
  }

  function onTurnEnd(session: DirectedSession, finalReply: string | null): void {
    if (shutdownController.signal.aborted || !isStudioSession(session) || session._destroyed) return;
    const endedAtMs = clock.nowMs();
    clearTimeout(settlingBySessionId.get(session.id)?.timer);
    settlingBySessionId.delete(session.id);
    if (finalReply !== null) {
      queueTurn({ session, endedAtMs, finalReply });
      return;
    }
    armSettle(session, endedAtMs, endedAtMs + settleMs * SETTLE_REARMS_MAX);
  }

  function onTraceAppended({ id, opensOperatorTurn }: { id: string; opensOperatorTurn: boolean }): void {
    const settling = settlingBySessionId.get(id);
    if (settling === undefined) return;
    if (opensOperatorTurn) {
      queueSettled(id);
      return;
    }
    armSettle(settling.session, settling.endedAtMs, settling.settleDeadlineMs);
  }

  async function verdictsOf(sessionIds: readonly string[]) {
    await loadWithUnsavedVerdicts();
    return directorVerdictsOf(digestState, sessionIds);
  }

  async function removeLeftoverCards(): Promise<void> {
    await store.load();
    if (digestState.hasSweptLeftoverCards) return;
    await boards.loaded;
    for (const summary of boards.snapshotMessage().boards) {
      if (summary.project === null) continue;
      const board = await boards.boardOf(summary.id);
      const ops = board === null ? [] : leftoverDirectorCardOps(board);
      if (ops.length === 0) continue;
      const reply = await boards.putWithoutReadCheck({ ...DIRECTOR_AUTHOR, project: summary.project }, summary.id, ops);
      if (!reply.body.ok) {
        logger.warn(`[director] leftover cards on ${summary.title} stayed: ${reply.body.error}`);
        return;
      }
    }
    digestState = { ...digestState, hasSweptLeftoverCards: true };
    const sweptState = digestState;
    await store.write(sweptState, () => `${JSON.stringify(sweptState, null, 2)}\n`);
  }

  void removeLeftoverCards().catch((error: unknown) => logger.warn(`[director] leftover cards stayed: ${errorMessage(error)}`));

  async function stop(): Promise<void> {
    shutdownController.abort();
    for (const settling of settlingBySessionId.values()) clearTimeout(settling.timer);
    settlingBySessionId.clear();
    queuedBySessionId.clear();
    await running;
    await triageChain;
    await store.idle();
  }

  return { onTurnEnd, onTraceAppended, verdictsOf, answerProgress, progressAnswersFor, triageAsks, noteAnswered, stop };
}

type Director = ReturnType<typeof createDirector>;

export { DIRECTOR_LANE_TOOLS, createDirector, isStudioSession };
export type { Director };
