import { isRecord } from '../../shared/coerce.ts';
import { dropRetiredProvider } from '../../shared/retired-provider-core.ts';

interface SavedProjectsHolder extends Record<string, unknown> {
  projects?: unknown;
}

function dropRetiredProjectFlags(config: SavedProjectsHolder): string | null {
  const projects = Array.isArray(config.projects) ? config.projects.filter(isRecord) : [];
  const flaggedProjects = projects.filter((project) => Object.hasOwn(project, 'questionManagerOn'));
  if (flaggedProjects.length === 0) return null;
  for (const project of flaggedProjects) delete project.questionManagerOn;
  return '[config] Removed projects[].questionManagerOn: the question manager is gone; agent questions always come to you.';
}

function parentLinkOfBranchOf(branchOf: Record<string, unknown>): Record<string, unknown> {
  return { sessionId: branchOf.parentId, box: { id: branchOf.aboutBoxId, title: branchOf.aboutTitle } };
}

function moveLegacyBranchLinks(config: SavedProjectsHolder): string | null {
  const projects = Array.isArray(config.projects) ? config.projects.filter(isRecord) : [];
  const linkedProjects = projects.filter((project) => Object.hasOwn(project, 'branchOf'));
  if (linkedProjects.length === 0) return null;
  for (const project of linkedProjects) {
    if (!Object.hasOwn(project, 'parent') && isRecord(project.branchOf)) project.parent = parentLinkOfBranchOf(project.branchOf);
    delete project.branchOf;
  }
  return `[config] Moved projects[].branchOf to projects[].parent on ${linkedProjects.length} project(s).`;
}

function dropRetiredOpenRouterSetup(config: SavedProjectsHolder): string | null {
  if (!Array.isArray(config.projects)) return null;
  let changedCount = 0;
  for (const project of config.projects) {
    if (!isRecord(project)) continue;
    const dropped = dropRetiredProvider(project.agentSetup);
    if (dropped === null) continue;
    changedCount += 1;
    if (dropped === 'openrouter' && project.agent === 'codex') delete project.resumeSessionId;
  }
  if (changedCount === 0) return null;
  return `[config] Moved ${changedCount} saved agent setup${changedCount === 1 ? '' : 's'} off OpenRouter, which Glimmervoid no longer offers, onto the agent's own default model.`;
}

const RETIRED_ARENA_PROJECT_FIELDS: readonly string[] = Object.freeze(['raceId', 'startSha', 'isStartPinned', 'isDoneMeansOff']);

function dropRetiredArena(config: SavedProjectsHolder): string | null {
  const projects = Array.isArray(config.projects) ? config.projects.filter(isRecord) : [];
  const removedFields = new Set<string>();
  let touchedProjectCount = 0;
  for (const project of projects) {
    const presentFields = RETIRED_ARENA_PROJECT_FIELDS.filter((field) => Object.hasOwn(project, field));
    if (presentFields.length === 0) continue;
    touchedProjectCount += 1;
    for (const field of presentFields) {
      delete project[field];
      removedFields.add(field);
    }
  }
  if (touchedProjectCount === 0) return null;
  return `[config] Removed ${[...removedFields].map((field) => `projects[].${field}`).join(', ')} on ${touchedProjectCount} project(s): Arena has been removed.`;
}

const PROJECT_MIGRATIONS = Object.freeze([dropRetiredProjectFlags, moveLegacyBranchLinks, dropRetiredOpenRouterSetup, dropRetiredArena]);

function migrateSavedProjects(holder: SavedProjectsHolder): string[] {
  return PROJECT_MIGRATIONS.map((migrate) => migrate(holder)).filter((message) => message !== null);
}

export { migrateSavedProjects };
