import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildTaskTitleRefinementPrompt, decideTaskTitleRefinement, parseRefinedTaskTitle,
} from '../session/core/task-title-core.ts';
import type { TaskTitleRefinementResult, TaskTitleSources } from '../session/core/task-title-core.ts';
import { buildBoardTitlePrompt, parseBoardTitle } from './core/board-title-core.ts';
import type { BoardNamingContext } from './core/board-title-core.ts';
import type { Session } from '../session/sessions.ts';
import { BrowserConfig } from '../shared/contracts/config.ts';
import { STATES } from '../shared/states.ts';
import { TIMEOUT_REASON, createLaneHold } from './lanes/lane-hold.ts';
import { readLaneResultFile } from './lanes/lane-spawn.ts';
import type { LaneSpawn } from './lanes/lane-spawn.ts';
import { errorMessage } from '../shared/text.ts';
import { DEFAULT_MODELS } from '../shared/contracts/agent-models.ts';
import { clock } from '../shared/clock.ts';

const PROMPT_FILE = 'task-title-prompt.txt';
const RESULT_FILE = 'task-title-result.json';
const BOOTSTRAP_PROMPT = `Read ${PROMPT_FILE} and follow its instructions`;
const TASK_TITLE_LANE_TOOLS = Object.freeze(['Read', 'Write']);
const DEFAULT_REFINER_SETTINGS = Object.freeze({ enabled: true, model: DEFAULT_MODELS.taskTitleRefiner, minIntervalSeconds: 60, timeoutSeconds: 60 });

interface BoardNamingRequest extends BoardNamingContext {
  boardId: string;
  provisionalTitle: string;
  sessionId: string;
}

interface TaskTitleRefinerOptions {
  getConfig: () => { taskTitle?: unknown };
  spawnLane: LaneSpawn;
  retitleBoard?: (boardId: string, provisionalTitle: string, title: string, namedForSessionId: string) => Promise<boolean>;
  nowFn?: () => number;
  logger?: Pick<Console, 'warn'>;
}

interface RefinementRequest {
  session: Session;
  revision: number;
  currentTitle: string | null;
  recentPrompts: readonly string[];
  titleSources: TaskTitleSources;
}

interface SessionRefinementState {
  substantivePromptsSinceRefinement: number;
  lastRefinementAt: number | null;
  recheckTimer: ReturnType<typeof setTimeout> | null;
  detach: () => void;
}

interface ActiveRefinement {
  request: RefinementRequest;
  controller: AbortController;
  promptsCountedAtStart: number;
  settled: Promise<void>;
}

const INVALID_OUTCOME: TaskTitleRefinementResult = { action: 'invalid' };

async function runTitleLane(laneName: string, promptFor: (resultPath: string) => string, model: string, spawnLane: LaneSpawn, signal: AbortSignal): Promise<Record<string, unknown> | null> {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-task-title-'));
  const resultPath = path.join(workDir, RESULT_FILE);
  try {
    await fs.writeFile(path.join(workDir, PROMPT_FILE), promptFor(resultPath), 'utf8');
    if (signal.aborted) return null;
    const earlyExit = await spawnLane({
      id: `task-title:${crypto.randomUUID()}`, name: laneName,
      cwd: workDir, prompt: BOOTSTRAP_PROMPT, agent: 'claude-code', model, signal,
    });
    if (signal.aborted) return null;
    const laneResult = await readLaneResultFile(resultPath);
    if (laneResult === null) throw new Error(earlyExit ?? `the agent ended without writing ${RESULT_FILE}`);
    return laneResult;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

async function refineTaskTitle(request: RefinementRequest, model: string, spawnLane: LaneSpawn, signal: AbortSignal): Promise<TaskTitleRefinementResult> {
  const laneResult = await runTitleLane('Task title refinement', (resultPath) => buildTaskTitleRefinementPrompt({
    currentTitle: request.currentTitle, recentPrompts: request.recentPrompts, titleSources: request.titleSources, resultPath,
  }), model, spawnLane, signal);
  if (signal.aborted) return INVALID_OUTCOME;
  return parseRefinedTaskTitle(laneResult);
}

function createTaskTitleRefiner({ getConfig, spawnLane, retitleBoard, nowFn = () => clock.nowMs(), logger = console }: TaskTitleRefinerOptions) {
  const statesBySession = new Map<Session, SessionRefinementState>();
  const queuedBySession = new Map<Session, RefinementRequest>();
  const lane = createLaneHold({ baseMs: DEFAULT_REFINER_SETTINGS.minIntervalSeconds * 1000, nowFn });
  let active: ActiveRefinement | null = null;
  let isStopped = false;
  let boardNamingQueue: Promise<void> = Promise.resolve();
  const boardNamingController = new AbortController();

  function settings() {
    const parsed = BrowserConfig.shape.taskTitle.safeParse(getConfig().taskTitle);
    if (!parsed.success) return { ...DEFAULT_REFINER_SETTINGS, enabled: false };
    return { ...DEFAULT_REFINER_SETTINGS, enabled: parsed.data?.refiner?.enabled ?? DEFAULT_REFINER_SETTINGS.enabled };
  }

  function canRefine(session: Session): boolean {
    return !isStopped && !session._destroyed && !session.ephemeral && !session.customTitle && settings().enabled;
  }

  function clearRecheck(session: Session): void {
    const state = statesBySession.get(session);
    if (!state?.recheckTimer) return;
    clearTimeout(state.recheckTimer);
    state.recheckTimer = null;
  }

  function scheduleRecheck(session: Session): void {
    const state = statesBySession.get(session);
    if (!state) return;
    clearRecheck(session);
    const cooldownEndsAt = Math.max((state.lastRefinementAt ?? nowFn()) + settings().minIntervalSeconds * 1000, lane.endsAt());
    state.recheckTimer = setTimeout(() => {
      state.recheckTimer = null;
      if (session.state !== STATES.IDLE && session.state !== STATES.COMPLETE) return;
      onTurnEnd(session);
    }, Math.max(cooldownEndsAt - nowFn(), 0));
    state.recheckTimer.unref();
  }

  function decisionFor(session: Session) {
    const state = statesBySession.get(session);
    return decideTaskTitleRefinement({
      substantivePromptsSinceRefinement: state?.substantivePromptsSinceRefinement ?? 0,
      lastRefinementAt: lane.isHeld() ? nowFn() : (state?.lastRefinementAt ?? null), now: nowFn(),
      minIntervalMs: settings().minIntervalSeconds * 1000,
      hasCustomTitle: Boolean(session.customTitle), isEphemeral: session.ephemeral,
    });
  }

  function startNext(): void {
    if (active || isStopped) return;
    for (const [session, request] of queuedBySession) {
      queuedBySession.delete(session);
      if (session.taskTitlePromptRevision !== request.revision) continue;
      if (!canRefine(session)) continue;
      if (lane.isHeld() || (request.currentTitle !== null && session.state !== STATES.IDLE && session.state !== STATES.COMPLETE)) {
        scheduleRecheck(session);
        continue;
      }
      start(request);
      return;
    }
  }

  function start(request: RefinementRequest): void {
    const state = statesBySession.get(request.session);
    if (!state) return;
    const promptsCountedAtStart = state.substantivePromptsSinceRefinement;
    state.substantivePromptsSinceRefinement = 0;
    state.lastRefinementAt = nowFn();
    const { model, timeoutSeconds } = settings();
    const controller = new AbortController();
    let hasTimedOut = false;
    const timeout = setTimeout(() => {
      hasTimedOut = true;
      controller.abort(new DOMException('timed out', TIMEOUT_REASON));
    }, timeoutSeconds * 1000);
    timeout.unref();
    const settled = Promise.resolve().then(() => lane.run(controller.signal, () => refineTaskTitle(request, model, spawnLane, controller.signal))).then(
      (outcome) => {
        if (hasTimedOut) logger.warn(`[task-title] refinement timed out after ${timeoutSeconds}s`);
        if (!controller.signal.aborted && outcome.action === 'invalid') logger.warn('[task-title] refinement returned no usable title');
        finish(request, outcome);
      },
      (error: unknown) => {
        logger.warn(`[task-title] refinement failed: ${errorMessage(error)}`);
        finish(request, INVALID_OUTCOME);
      },
    ).finally(() => clearTimeout(timeout));
    active = { request, controller, promptsCountedAtStart, settled };
  }

  function finish(request: RefinementRequest, refinement: TaskTitleRefinementResult): void {
    if (active?.request !== request) return;
    const wasAborted = active.controller.signal.aborted;
    const { promptsCountedAtStart } = active;
    active = null;
    if (request.session.taskTitlePromptRevision === request.revision) {
      const isApplicable = canRefine(request.session);
      const refinementToApply: TaskTitleRefinementResult = !wasAborted && isApplicable ? refinement : { action: 'invalid' };
      const state = statesBySession.get(request.session);
      if (refinementToApply.action === 'invalid' && isApplicable && state) state.substantivePromptsSinceRefinement += promptsCountedAtStart;
      request.session.applyTaskTitleRefinement(refinementToApply);
    }
    startNext();
  }

  function onTurnEnd(session: Session): void {
    clearRecheck(session);
    if (!canRefine(session)) {
      queuedBySession.delete(session);
      return;
    }
    const decision = decisionFor(session);
    if (decision.action === 'skip') {
      queuedBySession.delete(session);
      if (decision.reason === 'cooldown') scheduleRecheck(session);
      return;
    }
    const request: RefinementRequest = {
      session, revision: session.taskTitlePromptRevision, currentTitle: session.refinedTaskTitle, recentPrompts: session.recentTaskPrompts,
      titleSources: session.persistedTaskTitle?.sources ?? {},
    };
    queuedBySession.set(session, request);
    startNext();
  }

  function attachSession(session: Session): void {
    if (statesBySession.has(session) || session._destroyed || session.ephemeral || isStopped) return;
    const state: SessionRefinementState = { substantivePromptsSinceRefinement: 0, lastRefinementAt: null, recheckTimer: null, detach };
    statesBySession.set(session, state);
    function onPrompt(): void {
      state.substantivePromptsSinceRefinement++;
      if (session.refinedTaskTitle === null) onTurnEnd(session);
    }
    function onReset(): void {
      clearRecheck(session);
      state.substantivePromptsSinceRefinement = 0;
      state.lastRefinementAt = null;
      queuedBySession.delete(session);
      if (active?.request.session === session) active.controller.abort();
    }
    function onTitleChange(): void {
      if (!session.customTitle) return;
      clearRecheck(session);
      queuedBySession.delete(session);
      if (active?.request.session === session) active.controller.abort();
    }
    function detach(): void {
      session.off('task-prompt', onPrompt);
      session.off('task-title-reset', onReset);
      session.off('task-title-change', onTitleChange);
      session.off('teardown', detach);
      clearRecheck(session);
      statesBySession.delete(session);
      queuedBySession.delete(session);
      if (active?.request.session === session) active.controller.abort();
    }
    session.on('task-prompt', onPrompt);
    session.on('task-title-reset', onReset);
    session.on('task-title-change', onTitleChange);
    session.once('teardown', detach);
  }

  async function nameBoardNow(request: BoardNamingRequest): Promise<void> {
    await lane.untilReleased(boardNamingController.signal);
    const { enabled, model, timeoutSeconds } = settings();
    if (isStopped || !enabled || !retitleBoard) return;
    const signal = AbortSignal.any([boardNamingController.signal, AbortSignal.timeout(timeoutSeconds * 1000)]);
    const laneResult = await lane.run(signal, () => runTitleLane('Board naming', (resultPath) => buildBoardTitlePrompt(request, resultPath), model, spawnLane, signal));
    if (signal.aborted) return;
    const title = parseBoardTitle(laneResult, request);
    if (title === null || title === request.provisionalTitle) return;
    await retitleBoard(request.boardId, request.provisionalTitle, title, request.sessionId);
  }

  function nameBoard(request: BoardNamingRequest): Promise<void> {
    boardNamingQueue = boardNamingQueue.then(() => nameBoardNow(request)).catch((error: unknown) => {
      if (!isStopped) logger.warn(`[task-title] board naming failed: ${errorMessage(error)}`);
    });
    return boardNamingQueue;
  }

  async function stop(): Promise<void> {
    isStopped = true;
    for (const state of statesBySession.values()) state.detach();
    queuedBySession.clear();
    active?.controller.abort();
    boardNamingController.abort();
    await active?.settled;
    await boardNamingQueue;
  }

  return { attachSession, onTurnEnd, nameBoard, stop };
}

export { TASK_TITLE_LANE_TOOLS, createTaskTitleRefiner };
