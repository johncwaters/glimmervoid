import crypto from 'node:crypto';
import { DIRECTOR_LESSON_MAX_CHARS } from '../../../shared/contracts/director.ts';
import type {
  DirectorLesson,
  DirectorLessonScope,
  SessionLessonMemory,
} from '../../../shared/contracts/director.ts';

export interface LessonDeltaResult {
  changed: boolean;
  hash: string;
  applicableLessons: readonly DirectorLesson[];
  added: readonly DirectorLesson[];
  updated: readonly DirectorLesson[];
  removedIds: readonly string[];
  memory: SessionLessonMemory;
  deltaPromptSection: string;
}

export interface BuildLessonOptions {
  id: string;
  scope: DirectorLessonScope;
  projectPath: string | null;
  text: string;
  source: DirectorLesson['source'];
  enabled?: boolean;
  nowMs: number;
}

export function normalizeProjectKey(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.length > 0 ? normalized : '/';
}

export function applicableLessonsForProject(lessons: readonly DirectorLesson[], projectPath: string): DirectorLesson[] {
  const targetKey = normalizeProjectKey(projectPath);
  return lessons
    .filter((lesson) => lesson.enabled && (lesson.scope === 'general' || (lesson.projectPath !== null && normalizeProjectKey(lesson.projectPath) === targetKey)))
    .sort((left, right) => left.id.localeCompare(right.id));
}

export function hashLessonList(lessons: readonly Pick<DirectorLesson, 'id' | 'text'>[]): string {
  const canonical = lessons.map((lesson) => `${lesson.id}:${lesson.text}`).join('\n');
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function formatLessonDeltaSection(
  added: readonly DirectorLesson[],
  updated: readonly DirectorLesson[],
  removedIds: readonly string[],
): string {
  const lines: string[] = [];
  if (added.length > 0) {
    lines.push('Added working rules:');
    for (const lesson of added) lines.push(`- [${lesson.scope}] ${lesson.text}`);
  }
  if (updated.length > 0) {
    lines.push('Updated working rules:');
    for (const lesson of updated) lines.push(`- [${lesson.scope}] ${lesson.text}`);
  }
  if (removedIds.length > 0) {
    lines.push(`Removed working rule ids: ${removedIds.join(', ')}`);
  }
  return lines.join('\n');
}

export function computeLessonDelta(
  lessons: readonly DirectorLesson[],
  projectPath: string,
  previous: SessionLessonMemory | null,
): LessonDeltaResult {
  const applicableLessons = applicableLessonsForProject(lessons, projectPath);
  const hash = hashLessonList(applicableLessons);
  const lessonsById: Record<string, string> = {};
  for (const lesson of applicableLessons) {
    lessonsById[lesson.id] = lesson.text;
  }
  const memory: SessionLessonMemory = { hash, lessonsById };

  if (previous !== null && previous.hash === hash) {
    return { changed: false, hash, applicableLessons, added: [], updated: [], removedIds: [], memory, deltaPromptSection: '' };
  }

  const previousMap = previous?.lessonsById ?? {};
  const added: DirectorLesson[] = [];
  const updated: DirectorLesson[] = [];
  for (const lesson of applicableLessons) {
    if (!(lesson.id in previousMap)) {
      added.push(lesson);
      continue;
    }
    if (previousMap[lesson.id] !== lesson.text) updated.push(lesson);
  }
  const removedIds = Object.keys(previousMap).filter((lessonId) => !(lessonId in lessonsById)).sort();

  return {
    changed: true,
    hash,
    applicableLessons,
    added,
    updated,
    removedIds,
    memory,
    deltaPromptSection: formatLessonDeltaSection(added, updated, removedIds),
  };
}

export function pruneSessionLessonMemory(
  memory: Readonly<Record<string, SessionLessonMemory>>,
  keepSessionIds: ReadonlySet<string>,
): Record<string, SessionLessonMemory> {
  const pruned: Record<string, SessionLessonMemory> = {};
  for (const [sessionId, entry] of Object.entries(memory)) {
    if (keepSessionIds.has(sessionId)) pruned[sessionId] = entry;
  }
  return pruned;
}

export function buildLessonEntry(options: BuildLessonOptions): DirectorLesson {
  return {
    id: options.id,
    scope: options.scope,
    projectPath: options.scope === 'project' && options.projectPath ? normalizeProjectKey(options.projectPath) : null,
    text: options.text.trim().slice(0, DIRECTOR_LESSON_MAX_CHARS),
    enabled: options.enabled ?? (options.source !== 'scan'),
    source: options.source,
    createdAt: options.nowMs,
    updatedAt: options.nowMs,
  };
}
