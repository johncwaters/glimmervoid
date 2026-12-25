import path from "node:path";

import { RESUME_ID_RE, SHELL_AGENT_ID } from "../../shared/contracts/config.ts";
import { encodeProjectDir } from "./conversation-history.ts";

const AUTO_RESUME_IDLE_CUTOFF_MS = 24 * 60 * 60 * 1000;
const AUTO_CONTINUE_PROMPT = "Glimmervoid restarted while you were working and resumed this conversation. This is not a new request from the user: carry on with the task you were working on. Any tool call, background command, monitor or subagent that was running was stopped and its outcome is unknown, so check the current state, such as files, git status and running processes, before relying on it or repeating it, and start again any background work the task still needs. If you were waiting on an answer from the user, ask that question again. Do not recap or ask for confirmation. If the task was already finished, say so in one line.";
const SPAWNED_SESSIONS_NOTE = "The sessions you spawned are still yours, with their work and unread messages: list and read them before you spawn any again.";

function validResumeSessionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return RESUME_ID_RE.test(value) ? value : null;
}

interface ResumeTargetOptions {
  resumeSessionId: string | null;
  transcriptPath: string | null;
  projectsDirs: readonly string[];
  cwds: readonly string[];
}

interface ResumeTarget {
  resumeSessionId: string | null;
  transcriptPath: string | null;
  checkedTranscriptPaths: string[];
}

interface ReportedResumeId {
  currentResumeSessionId: string | null;
  reportedId: string;
  signal: string | null | undefined;
  sessionStartSource: string | null | undefined;
  confidence?: string | null | undefined;
}

interface AutoResumeProject {
  id: string;
  agent?: string;
  wasActive?: boolean;
  wasWorking?: boolean;
  lastWorkedAt?: number;
  resumeSessionId?: string | null;
  canRestartFromBrief?: boolean;
}

interface AutoResumeConfig {
  autoResume?: boolean;
  [key: string]: unknown;
}

function hasBeenIdleTooLong(project: AutoResumeProject, nowMs: number): boolean {
  if (project.wasWorking === true) return false;
  if (typeof project.lastWorkedAt !== "number") return false;
  return nowMs - project.lastWorkedAt > AUTO_RESUME_IDLE_CUTOFF_MS;
}

function pickAutoResume(
  projects: readonly AutoResumeProject[] | null | undefined,
  config: AutoResumeConfig | null | undefined,
  nowMs: number,
): string[] {
  if (!Array.isArray(projects)) return [];
  if (config && config.autoResume === false) return [];
  const picked: string[] = [];
  const workingFirst = projects.toSorted((first, second) => Number(second?.wasWorking === true) - Number(first?.wasWorking === true));
  for (const project of workingFirst) {
    if (!project?.wasActive) continue;
    if (project.agent === SHELL_AGENT_ID) {
      picked.push(project.id);
      continue;
    }
    if (validResumeSessionId(project.resumeSessionId) === null && project.canRestartFromBrief !== true) continue;
    if (hasBeenIdleTooLong(project, nowMs)) continue;
    picked.push(project.id);
  }
  return picked;
}

function transcriptPathCandidates(
  { resumeSessionId, transcriptPath, projectsDirs, cwds }: ResumeTargetOptions,
): string[] {
  const candidates: string[] = [];
  const transcriptFileName = `${resumeSessionId}.jsonl`;
  if (transcriptPath && path.basename(transcriptPath) === transcriptFileName) {
    candidates.push(transcriptPath);
  }
  for (const projectsDir of projectsDirs) {
    for (const cwd of cwds) {
      candidates.push(path.join(projectsDir, encodeProjectDir(cwd), transcriptFileName));
    }
  }
  return Array.from(new Set(candidates));
}

interface ResumeTargetFs {
  existsSync: (transcriptPath: string) => boolean;
  readdirSync: (directoryPath: string) => string[];
}

function findTranscriptInAnyProjectDir(
  projectsDirs: readonly string[],
  transcriptFileName: string,
  resumeFs: ResumeTargetFs,
): string | null {
  for (const projectsDir of projectsDirs) {
    let projectDirNames: string[];
    try { projectDirNames = resumeFs.readdirSync(projectsDir); } catch { continue; }
    for (const projectDirName of projectDirNames) {
      const candidate = path.join(projectsDir, projectDirName, transcriptFileName);
      if (resumeFs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function resolveResumeTarget(
  options: ResumeTargetOptions,
  resumeFs: ResumeTargetFs,
): ResumeTarget {
  if (!options.resumeSessionId) {
    return { resumeSessionId: null, transcriptPath: null, checkedTranscriptPaths: [] };
  }
  const candidates = transcriptPathCandidates(options);
  const checkedTranscriptPaths: string[] = [];
  for (const candidate of candidates) {
    checkedTranscriptPaths.push(candidate);
    if (!resumeFs.existsSync(candidate)) continue;
    return { resumeSessionId: options.resumeSessionId, transcriptPath: candidate, checkedTranscriptPaths };
  }
  const movedTranscriptPath = findTranscriptInAnyProjectDir(options.projectsDirs, `${options.resumeSessionId}.jsonl`, resumeFs);
  if (movedTranscriptPath) {
    return { resumeSessionId: options.resumeSessionId, transcriptPath: movedTranscriptPath, checkedTranscriptPaths };
  }
  return { resumeSessionId: null, transcriptPath: candidates[0] || null, checkedTranscriptPaths };
}

function shouldAdoptReportedResumeId(
  { currentResumeSessionId, reportedId, signal, sessionStartSource, confidence }: ReportedResumeId,
): boolean {
  if (!currentResumeSessionId) return true;
  if (reportedId === currentResumeSessionId) return false;
  if (String(confidence || "").toLowerCase() === "low") return false;
  if (signal === "session-start") {
    return String(sessionStartSource || "").toLowerCase() === "clear";
  }
  if (signal === "session-end") return false;
  return true;
}

function isConversationReplacedAtStartup(
  { hasPromptSinceSpawn, currentResumeSessionId, reportedId, sessionStartSource }: { hasPromptSinceSpawn: boolean; currentResumeSessionId: string | null; reportedId: string; sessionStartSource: unknown },
): boolean {
  if (!hasPromptSinceSpawn) return false;
  if (String(sessionStartSource || "").toLowerCase() !== "startup") return false;
  return !!currentResumeSessionId && reportedId !== currentResumeSessionId;
}

function resumePromptFor(project: AutoResumeProject | undefined, hasSpawnedSessions = false): string | null {
  if (project?.wasWorking !== true) return null;
  return hasSpawnedSessions ? `${AUTO_CONTINUE_PROMPT} ${SPAWNED_SESSIONS_NOTE}` : AUTO_CONTINUE_PROMPT;
}

export { isConversationReplacedAtStartup, pickAutoResume, resolveResumeTarget, resumePromptFor, shouldAdoptReportedResumeId, AUTO_CONTINUE_PROMPT, RESUME_ID_RE };
