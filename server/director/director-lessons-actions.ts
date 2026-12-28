import { DIRECTOR_MAX_LESSONS, DirectorScanResult } from '../../shared/contracts/director.ts';
import type { DirectorLesson } from '../../shared/contracts/director.ts';
import { errorMessage } from '../../shared/text.ts';
import { buildLessonEntry, normalizeProjectKey } from './core/director-core.ts';
import {
  buildDirectorScanPrompt,
  extractTraceExcerptsForScan,
  parseLessonScanResult,
} from './core/director-prompts-core.ts';
import { runEphemeralDirectorLane } from './director-lane-runner.ts';
import type {
  DirectorActionOutcome,
  DirectorLessonMutationInput,
  DirectorRuntime,
} from './director-types.ts';

export interface LessonActionCallbacks {
  persistState: (runtime: DirectorRuntime) => void;
  broadcastState: (runtime: DirectorRuntime) => void;
}

function isRuntimeStopped(runtime: DirectorRuntime): boolean {
  return runtime.lifecycle === 'stopped';
}

export async function handleScanLessons(
  runtime: DirectorRuntime,
  callbacks: LessonActionCallbacks,
  sessionIds?: readonly string[],
): Promise<DirectorActionOutcome> {
  if (runtime.lifecycle === 'stopped') return { ok: false, error: 'Director is stopped.' };
  if (runtime.lifecycle === 'scanning') return { ok: false, error: 'Lesson scan is already running.' };
  const readTracePage = runtime.deps.readTracePage;
  if (!readTracePage) return { ok: false, error: 'Session trace reader is unavailable.' };
  runtime.lifecycle = 'scanning';
  callbacks.broadcastState(runtime);
  try {
    await runtime.store.load();
    if (isRuntimeStopped(runtime)) return { ok: false, error: 'Director stopped during scan.' };
    const targetIdSet = sessionIds && sessionIds.length > 0 ? new Set(sessionIds) : null;
    const candidates = runtime.deps.listSessions().filter((session) => !session.ephemeral && (!targetIdSet || targetIdSet.has(session.id)));
    const traceInputs = await Promise.all(candidates.map(async (session) => {
      const page = await readTracePage(session.id, { after: 0, endingAt: 'tail' });
      return { sessionId: session.id, sessionName: session.name, projectPath: session.path, records: page.records };
    }));
    const untrustedItems = extractTraceExcerptsForScan(traceInputs);
    if (untrustedItems.length === 0) {
      runtime.persisted = { ...runtime.persisted, lastScanAt: runtime.nowMs() };
      callbacks.persistState(runtime);
      return { ok: true };
    }
    const rawScan = await runEphemeralDirectorLane({
      spawnLane: runtime.deps.spawnLane,
      activeControllers: runtime.activeControllers,
      isStopped: () => runtime.lifecycle === 'stopped',
      nowMs: runtime.nowMs,
      makeId: runtime.makeId,
      laneIdPrefix: 'director:scan',
      laneName: 'Director scan lessons',
      untrustedItems,
      promptFor: (resultPath) => buildDirectorScanPrompt(resultPath),
    });
    if (isRuntimeStopped(runtime)) return { ok: false, error: 'Director stopped during scan.' };
    if (rawScan === null || !DirectorScanResult.safeParse(rawScan).success) {
      return { ok: false, error: 'Lesson scan did not return a valid result.' };
    }
    const timestampMs = runtime.nowMs();
    const addedLessons = parseLessonScanResult(rawScan, runtime.persisted.lessons, timestampMs, runtime.makeId);
    const remainingSlots = Math.max(0, DIRECTOR_MAX_LESSONS - runtime.persisted.lessons.length);
    const lessonsToAdd = addedLessons.slice(0, remainingSlots);
    runtime.persisted = {
      ...runtime.persisted,
      lastScanAt: timestampMs,
      lessons: [...lessonsToAdd, ...runtime.persisted.lessons],
    };
    callbacks.persistState(runtime);
    return { ok: true };
  } catch (error) {
    runtime.logger.warn(`[director] lesson scan failed: ${errorMessage(error)}`);
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (runtime.lifecycle === 'scanning') runtime.lifecycle = 'idle';
    callbacks.broadcastState(runtime);
  }
}

export function handleDeleteLesson(
  runtime: DirectorRuntime,
  callbacks: LessonActionCallbacks,
  lessonId: string | undefined,
): DirectorActionOutcome {
  if (!lessonId) return { ok: false, error: 'Lesson id is required.' };
  const filtered = runtime.persisted.lessons.filter((lesson) => lesson.id !== lessonId);
  if (filtered.length === runtime.persisted.lessons.length) return { ok: false, error: 'Lesson not found.' };
  runtime.persisted = { ...runtime.persisted, lessons: filtered };
  callbacks.persistState(runtime);
  callbacks.broadcastState(runtime);
  return { ok: true };
}

export function handleUpsertLesson(
  runtime: DirectorRuntime,
  callbacks: LessonActionCallbacks,
  input: DirectorLessonMutationInput,
): DirectorActionOutcome {
  const trimmedText = input.text?.trim() ?? '';
  if (trimmedText.length === 0) return { ok: false, error: 'Lesson text is required.' };
  const scope = input.scope ?? 'general';
  const projectPath = scope === 'project' && input.projectPath ? normalizeProjectKey(input.projectPath) : null;
  if (scope === 'project' && !projectPath) return { ok: false, error: 'Project path is required for project lessons.' };
  const timestampMs = runtime.nowMs();
  const existing = input.id ? runtime.persisted.lessons.find((lesson) => lesson.id === input.id) : undefined;
  if (existing) {
    const updatedLesson: DirectorLesson = {
      ...existing,
      scope,
      projectPath,
      text: trimmedText,
      enabled: input.enabled ?? existing.enabled,
      updatedAt: timestampMs,
    };
    runtime.persisted = {
      ...runtime.persisted,
      lessons: runtime.persisted.lessons.map((lesson) => (lesson.id === existing.id ? updatedLesson : lesson)),
    };
    callbacks.persistState(runtime);
    callbacks.broadcastState(runtime);
    return { ok: true };
  }
  if (runtime.persisted.lessons.length >= DIRECTOR_MAX_LESSONS) return { ok: false, error: 'Maximum lesson count reached.' };
  const created: DirectorLesson = buildLessonEntry({
    id: runtime.makeId(),
    scope,
    projectPath,
    text: trimmedText,
    source: 'manual',
    enabled: input.enabled ?? true,
    nowMs: timestampMs,
  });
  runtime.persisted = { ...runtime.persisted, lessons: [created, ...runtime.persisted.lessons] };
  callbacks.persistState(runtime);
  callbacks.broadcastState(runtime);
  return { ok: true };
}
