import type { z } from 'zod';
import { ENGINE_RUNS_AT_ONCE_MAX, ENGINE_STATE_MAX_BYTES, ENGINE_WAITING_ACTIONS_MAX, ENGINE_WAITING_RUNS_MAX, ENGINE_WAKE_GAP_MS, EngineOutput, JOB_OUTPUT_MAX_BYTES } from '../../shared/contracts/pack-engine.ts';
import type { EngineEvent, EngineInput, EngineStart } from '../../shared/contracts/pack-engine.ts';
import type { PackEngine, PackOnDisk } from '../../shared/contracts/pack.ts';
import { nextBackoffMs } from '../../shared/backoff.ts';
import { errorMessage } from '../../shared/text.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../../shared/timer-deps.ts';
import { parseJsonOrNull } from '../core/json-core.ts';
import { createKeyedSerialQueue } from '../spawn-gate.ts';
import { packCommandRef, packEngineOf, packJobsOf, packWorkersOf, workerRunRef } from './core/pack-core.ts';
import { createPackCommandRunner, failedRun, firstCharacters, packCommandWords } from './pack-command.ts';
import type { PackJobRunner, PackRunOutcome } from './pack-command.ts';
import type { PackData } from './pack-data.ts';
import type { RunPackWorker } from './pack-worker.ts';
import type { PackCommandSettings } from './pack-settings.ts';
import type { PackStore } from './pack-store.ts';

const ENGINE_COMMAND_REF = 'engine';
const WAKE_MAX_DELAY_MS = 24 * 60 * 60_000;
const FAILURE_QUIET_MS = 2 * 60 * 60_000;
const ENGINE_OUTPUT_MAX_BYTES = ENGINE_STATE_MAX_BYTES * 2;

type EngineRun = { start: EngineStart; abort: AbortController };
type EventOutcome = { ok: true; refusal: string | null } | { ok: false; error: string };

type LiveEngine = {
  pack: PackOnDisk;
  engine: PackEngine;
  lifetime: AbortController;
  runsByKey: Map<string, EngineRun>;
  unsettledRuns: Set<EngineRun>;
  waitingRuns: EngineStart[];
  lastStartAtMsByRun: Map<string, number>;
  wakeTimer: TimerHandle | null;
  retryTimer: TimerHandle | null;
  runTimer: TimerHandle | null;
  failureCount: number;
  lastFailureAtMs: number;
  waitingActionCount: number;
  isAttentionRaised: boolean;
};

const STOPPED: EventOutcome = { ok: false, error: 'the pack engine was stopped' };

function answerProblemOf(issue: z.core.$ZodIssue): string {
  const issuesByShape = issue.code === 'invalid_union' ? issue.errors : [];
  const issuesOfNamedRun = issuesByShape.find((issues) => issues.every(({ path }) => path[0] !== 'run'));
  const problem = issuesOfNamedRun?.[0] ?? issuesByShape[0]?.[0];
  if (problem === undefined) return `${issue.path.join('.') || '(root)'}: ${issue.message}`;
  return `${[...issue.path, ...problem.path].join('.')}: ${problem.message}`;
}

export function createPackEngines({ homeDir, packStore, packData, commandSettings, runOnce, runWorker, notify, onAttentionChanged, log, now, setTimeoutFn = DEFAULT_TIMER_FNS.setTimeoutFn, clearTimeoutFn = DEFAULT_TIMER_FNS.clearTimeoutFn }: {
  homeDir: string;
  packStore: Pick<PackStore, 'packsInUse' | 'panelInUse'>;
  packData: Pick<PackData, 'readEngineState' | 'saveEngineState' | 'saveEngineError'>;
  commandSettings: (pack: PackOnDisk, commandRef: string) => Promise<PackCommandSettings>;
  runOnce: PackJobRunner['runOnce'];
  runWorker: RunPackWorker;
  notify: (packName: string, text: string) => void;
  onAttentionChanged: () => void;
  log: { warn: (message: string) => void };
  now: () => number;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
}) {
  const runner = createPackCommandRunner({ homeDir });
  const eventQueue = createKeyedSerialQueue();
  const enginesByPackName = new Map<string, LiveEngine>();
  let isStopped = false;

  function clearTimer(live: LiveEngine, timerName: 'wakeTimer' | 'retryTimer' | 'runTimer'): void {
    const timer = live[timerName];
    if (timer !== null) clearTimeoutFn(timer);
    live[timerName] = null;
  }

  function armTimer(live: LiveEngine, timerName: 'wakeTimer' | 'retryTimer' | 'runTimer', delayMs: number, fire: () => void): void {
    clearTimer(live, timerName);
    if (live.lifetime.signal.aborted) return;
    live[timerName] = unrefTimer(setTimeoutFn(() => {
      live[timerName] = null;
      fire();
    }, delayMs));
  }

  function armWake(live: LiveEngine, wakeAtMs: number): void {
    armTimer(live, 'wakeTimer', Math.min(WAKE_MAX_DELAY_MS, wakeAtMs - now()), () => {
      if (now() < wakeAtMs) return armWake(live, wakeAtMs);
      void sendEvent(live, () => ({ type: 'wake' }));
    });
  }

  function startEvent(live: LiveEngine): EngineEvent {
    return { type: 'start', liveRunKeys: [...live.runsByKey.keys(), ...live.waitingRuns.map(({ key }) => key)] };
  }

  function oweStart(live: LiveEngine): void {
    if (live.retryTimer !== null) return;
    const hasBeenQuiet = now() - live.lastFailureAtMs > FAILURE_QUIET_MS;
    live.failureCount = hasBeenQuiet ? 1 : live.failureCount + 1;
    live.lastFailureAtMs = now();
    armTimer(live, 'retryTimer', nextBackoffMs({ attempt: live.failureCount, jitter: 'half' }), () => void sendEvent(live, () => startEvent(live)));
  }

  async function failed(live: LiveEngine, error: string): Promise<EventOutcome> {
    if (live.lifetime.signal.aborted) return STOPPED;
    clearTimer(live, 'wakeTimer');
    oweStart(live);
    log.warn(`[packs] the engine of pack ${live.pack.header.name} ${error}`);
    const saved = await packData.saveEngineError(live.pack.header.name, live.pack.dir, error);
    if (!saved.ok) log.warn(`[packs] the engine error of pack ${live.pack.header.name} was not saved: ${saved.error}`);
    return { ok: false, error: `the pack engine ${error}` };
  }

  async function answerOf(live: LiveEngine, event: EngineEvent): Promise<{ ok: true; output: EngineOutput } | { ok: false; error: string }> {
    const { pack, engine, lifetime } = live;
    const read = await packData.readEngineState(pack.header.name, pack.dir);
    if (!read.ok) return read;
    const settings = await commandSettings(pack, ENGINE_COMMAND_REF);
    if (settings.unreadable !== null) return { ok: false, error: `did not run: ${settings.unreadable}` };
    const input: EngineInput = { v: 1, nowMs: now(), event, state: read.state, host: { stateMaxBytes: ENGINE_STATE_MAX_BYTES, jobOutputMaxBytes: JOB_OUTPUT_MAX_BYTES } };
    const outcome = await runner.run(packCommandWords(engine.command, pack.dir), {
      settings, extraEnv: {}, timeoutMs: engine.timeoutSeconds * 1000, maxBufferBytes: ENGINE_OUTPUT_MAX_BYTES, input: `${JSON.stringify(input)}\n`, signal: lifetime.signal,
    });
    if ('emptyCommand' in outcome) return { ok: false, error: 'has an empty command' };
    if (outcome.timedOut) return { ok: false, error: `timed out after ${engine.timeoutSeconds}s` };
    if (!outcome.run.ok) return { ok: false, error: `failed: ${outcome.errorText(outcome.run.stderr) || 'no error output'}` };
    const parsed = EngineOutput.safeParse(parseJsonOrNull(outcome.run.stdout));
    if (parsed.success) return { ok: true, output: parsed.data };
    return { ok: false, error: `printed an answer Glimmervoid cannot read: ${firstCharacters(answerProblemOf(parsed.error.issues[0]))}` };
  }

  function newRunsOf(live: LiveEngine, output: EngineOutput): { ok: true; waitingRuns: EngineStart[] } | { ok: false; error: string } {
    const declaredRefs = new Set([...packJobsOf(live.pack).map((job) => packCommandRef('job', job.id)), ...packWorkersOf(live.pack).map((worker) => workerRunRef(worker.id))]);
    const unknownRun = output.start.find(({ run }) => !declaredRefs.has(run));
    if (unknownRun) return { ok: false, error: `started ${unknownRun.run}, which the pack does not declare` };
    const stoppedKeys = new Set(output.stop);
    const waitingRuns = live.waitingRuns.filter(({ key }) => !stoppedKeys.has(key));
    const takenKeys = new Set([...live.runsByKey.keys()].filter((key) => !stoppedKeys.has(key)).concat(waitingRuns.map(({ key }) => key)));
    for (const start of output.start) {
      if (takenKeys.has(start.key)) continue;
      takenKeys.add(start.key);
      waitingRuns.push(start);
    }
    if (waitingRuns.length > ENGINE_WAITING_RUNS_MAX) return { ok: false, error: `has ${waitingRuns.length} runs waiting; at most ${ENGINE_WAITING_RUNS_MAX} may wait` };
    return { ok: true, waitingRuns };
  }

  async function handleEvent(live: LiveEngine, event: EngineEvent): Promise<EventOutcome> {
    const answer = await answerOf(live, event);
    if (live.lifetime.signal.aborted) return STOPPED;
    if (!answer.ok) return failed(live, answer.error);
    const { output } = answer;
    if (output.notify !== undefined && !live.engine.notifies) return failed(live, 'sent a notification without notifies in pack.json');
    const newRuns = newRunsOf(live, output);
    if (!newRuns.ok) return failed(live, newRuns.error);
    const saved = await packData.saveEngineState(live.pack.header.name, live.pack.dir, output.state);
    if (live.lifetime.signal.aborted) return STOPPED;
    if (!saved.ok) return failed(live, saved.error);
    if (event.type === 'start') clearTimer(live, 'retryTimer');
    for (const key of output.stop) {
      live.runsByKey.get(key)?.abort.abort();
      live.runsByKey.delete(key);
    }
    live.waitingRuns = newRuns.waitingRuns;
    startWaitingRuns(live);
    clearTimer(live, 'wakeTimer');
    if (output.wakeAtMs !== undefined) armWake(live, Math.max(output.wakeAtMs, now() + ENGINE_WAKE_GAP_MS));
    if (output.notify !== undefined) notify(live.pack.header.name, output.notify);
    if (output.isAttentionRaised !== undefined) setAttention(live, output.isAttentionRaised);
    return { ok: true, refusal: output.error ?? null };
  }

  function setAttention(live: LiveEngine, isAttentionRaised: boolean): void {
    if (live.isAttentionRaised === isAttentionRaised) return;
    live.isAttentionRaised = isAttentionRaised;
    onAttentionChanged();
  }

  function sendEvent(live: LiveEngine, eventNow: () => EngineEvent | null): Promise<EventOutcome> {
    return eventQueue.run(live.pack.header.name, async () => {
      if (live.lifetime.signal.aborted) return STOPPED;
      const event = eventNow();
      if (event === null) return STOPPED;
      return handleEvent(live, event).catch((error: unknown) => failed(live, errorMessage(error)));
    });
  }

  function runResultEvent({ start: { key, run } }: EngineRun, outcome: PackRunOutcome): EngineEvent {
    if (outcome.ok) return { type: 'run-result', key, run, ok: true, output: outcome.output };
    return { type: 'run-result', key, run, ok: false, error: outcome.error, isTimedOut: outcome.isTimedOut, missingKeys: outcome.missingKeys };
  }

  async function runStarted({ pack }: LiveEngine, start: EngineStart, signal: AbortSignal): Promise<PackRunOutcome> {
    if ('items' in start) {
      const worker = packWorkersOf(pack).find(({ id }) => workerRunRef(id) === start.run);
      return worker ? runWorker({ pack, worker, items: start.items, signal }) : failedRun(`${start.run} is gone from the pack`);
    }
    const job = packJobsOf(pack).find(({ id }) => packCommandRef('job', id) === start.run);
    return job ? runOnce(pack, job, { input: start.input, signal }) : failedRun(`${start.run} is gone from the pack`);
  }

  async function finishRun(live: LiveEngine, engineRun: EngineRun): Promise<void> {
    const { start } = engineRun;
    const outcome = await runStarted(live, start, AbortSignal.any([live.lifetime.signal, engineRun.abort.signal]))
      .catch((error: unknown) => failedRun(errorMessage(error)));
    live.unsettledRuns.delete(engineRun);
    if (live.lifetime.signal.aborted) return;
    startWaitingRuns(live);
    await sendEvent(live, () => {
      if (live.runsByKey.get(start.key) !== engineRun) return null;
      live.runsByKey.delete(start.key);
      return runResultEvent(engineRun, outcome);
    });
  }

  function startWaitingRuns(live: LiveEngine): void {
    clearTimer(live, 'runTimer');
    const dueAtMsOf = ({ run }: EngineStart) => (live.lastStartAtMsByRun.get(run) ?? -Infinity) + ENGINE_WAKE_GAP_MS;
    const hasFreeSlot = () => live.unsettledRuns.size < ENGINE_RUNS_AT_ONCE_MAX;
    while (hasFreeSlot()) {
      const dueIndex = live.waitingRuns.findIndex((start) => dueAtMsOf(start) <= now());
      if (dueIndex === -1) break;
      const [start] = live.waitingRuns.splice(dueIndex, 1);
      const engineRun: EngineRun = { start, abort: new AbortController() };
      live.runsByKey.set(start.key, engineRun);
      live.unsettledRuns.add(engineRun);
      live.lastStartAtMsByRun.set(start.run, now());
      void finishRun(live, engineRun);
    }
    if (live.waitingRuns.length === 0 || !hasFreeSlot()) return;
    armTimer(live, 'runTimer', Math.max(0, Math.min(...live.waitingRuns.map(dueAtMsOf)) - now()), () => startWaitingRuns(live));
  }

  function stopEngine(live: LiveEngine): void {
    enginesByPackName.delete(live.pack.header.name);
    live.lifetime.abort();
    for (const timerName of ['wakeTimer', 'retryTimer', 'runTimer'] as const) clearTimer(live, timerName);
    if (live.isAttentionRaised) onAttentionChanged();
  }

  function startEngine(pack: PackOnDisk, engine: PackEngine): void {
    const live: LiveEngine = {
      pack, engine, lifetime: new AbortController(), runsByKey: new Map(), unsettledRuns: new Set(), waitingRuns: [], lastStartAtMsByRun: new Map(),
      wakeTimer: null, retryTimer: null, runTimer: null, failureCount: 0, lastFailureAtMs: -Infinity, waitingActionCount: 0, isAttentionRaised: false,
    };
    enginesByPackName.set(pack.header.name, live);
    void sendEvent(live, () => startEvent(live));
  }

  function sync(): void {
    if (isStopped) return;
    const enginePacks = packStore.packsInUse().flatMap((pack) => {
      const engine = packEngineOf(pack);
      return engine === null ? [] : [{ pack, engine }];
    });
    const wantedByPackName = new Map(enginePacks.map(({ pack, engine }) => [pack.header.name, { pack, engine }]));
    for (const live of [...enginesByPackName.values()]) {
      const wanted = wantedByPackName.get(live.pack.header.name)?.pack;
      if (wanted?.fingerprint === live.pack.fingerprint && wanted.dir === live.pack.dir) continue;
      stopEngine(live);
    }
    for (const [packName, { pack, engine }] of wantedByPackName) {
      if (!enginesByPackName.has(packName)) startEngine(pack, engine);
    }
  }

  function settingsChanged(packName: string): void {
    const live = enginesByPackName.get(packName);
    if (live) void sendEvent(live, () => startEvent(live));
  }

  function workerAccessChanged(): void {
    for (const [packName, { pack }] of enginesByPackName) {
      if (packWorkersOf(pack).length > 0) settingsChanged(packName);
    }
  }

  function isAttentionRaised(packName: string): boolean {
    return enginesByPackName.get(packName)?.isAttentionRaised ?? false;
  }

  async function panelAction({ pack: packName, panelId, action }: { pack: string; panelId: string; action: unknown }): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!packStore.panelInUse(packName, panelId)?.panel.acts.includes('engine')) return { ok: false, error: `panel ${panelId} of ${packName} is not approved with engine under acts` };
    const live = enginesByPackName.get(packName);
    if (!live) return { ok: false, error: `${packName} has no engine running` };
    if (live.waitingActionCount >= ENGINE_WAITING_ACTIONS_MAX) return { ok: false, error: 'the pack engine is busy; try again in a moment' };
    live.waitingActionCount += 1;
    const outcome = await sendEvent(live, () => ({ type: 'action', action }));
    live.waitingActionCount -= 1;
    if (!outcome.ok) return outcome;
    return outcome.refusal === null ? { ok: true } : { ok: false, error: outcome.refusal };
  }

  async function panelSeen({ pack: packName, panelId }: { pack: string; panelId: string }): Promise<void> {
    const live = enginesByPackName.get(packName);
    if (!live?.isAttentionRaised || !packStore.panelInUse(packName, panelId)?.panel.acts.includes('engine')) return;
    await sendEvent(live, () => (live.isAttentionRaised ? { type: 'seen', panelId } : null));
  }

  async function stop(): Promise<void> {
    isStopped = true;
    const engines = [...enginesByPackName.values()];
    engines.forEach(stopEngine);
    await Promise.all(engines.map((live) => eventQueue.run(live.pack.header.name, () => undefined)));
  }

  return { sync, settingsChanged, workerAccessChanged, isAttentionRaised, panelAction, panelSeen, stop };
}

export type PackEngines = ReturnType<typeof createPackEngines>;
