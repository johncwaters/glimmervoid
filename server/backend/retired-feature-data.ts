import { lstat, readdir, readFile, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { makeFoldersWritable, removeEveryPrivateAgentHome } from '../../session/agent-home.ts';
import { AGENT_HOME_IN_USE_LOCK_NAME, AGENT_HOME_SOURCES_NAME } from '../../session/core/agent-home-core.ts';
import { errorMessage } from '../../shared/text.ts';
import { isRecord } from '../../shared/coerce.ts';
import { dropRetiredProvider } from '../../shared/retired-provider-core.ts';
import { writeJsonAtomic } from '../json-file.ts';
import type { RemovalCause } from '../../shared/contracts/removal-record.ts';
import { recordSweptPath } from '../removal-journal.ts';

const RETIRED_RUNS_FOLDER = 'benchmark-runs';
const SUITES_FOLDER = 'benchmarks';
const RETIRED_SUITE_FOLDERS: readonly string[] = Object.freeze(['runs', 'work']);
const RETIRED_WORKTREES_FOLDER = 'worktrees';
const RETIRED_ISSUES_CACHE_FILE = 'issues-cache.json';
const RETIRED_TEAM_REVIEW_STATE_FILE = 'team-review-state.json';
const RETIRED_TEAM_REVIEW_FOLDERS: readonly string[] = Object.freeze(['team-review-work', 'team-review-worktrees']);
const RETIRED_CODER_OWNED_WORKSPACES_FILE = 'coder-owned-workspaces.json';
const RETIRED_ACP_HOME_FOLDER = 'acp';
const AGENT_HOMES_FOLDER = 'agent-homes';
const CODEX_AGENT_HOMES_FOLDER = path.join(AGENT_HOMES_FOLDER, 'codex');
const RETIRED_AGENT_HOME_VENDORS: readonly string[] = Object.freeze(['kimi', 'gemini', 'qwen', 'copilot', 'grok']);
const SANDBOXED_HOMES_FOLDER = 'sandboxed';
const SANDBOXED_ACCOUNT_HOME_PREFIX = 'account-';

interface RetiredWorktreeRemover {
  removeWorktreeByPath(args: { projectPath: string; cwd: string; cause: 'benchmark' }): Promise<{ ok: boolean; err?: string; removalKept?: string }>;
}

function worktreeOwnerRepo(gitFileText: string): string | null {
  const gitDir = /^gitdir:\s*(.+)$/m.exec(gitFileText)?.[1]?.trim();
  if (!gitDir) return null;
  const worktreesDir = path.dirname(gitDir);
  const dotGitDir = path.dirname(worktreesDir);
  if (path.basename(worktreesDir) !== 'worktrees' || path.basename(dotGitDir) !== '.git') return null;
  return path.dirname(dotGitDir);
}

async function unregisterWorktrees(worktreesDir: string, git: RetiredWorktreeRemover, log: Pick<Console, 'warn'>): Promise<boolean> {
  const entries = await readdir(worktreesDir, { withFileTypes: true }).catch(() => []);
  let isEveryRegistrationGone = true;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const worktreePath = path.join(worktreesDir, entry.name);
    const projectPath = worktreeOwnerRepo(await readFile(path.join(worktreePath, '.git'), 'utf8').catch(() => ''));
    if (!projectPath) continue;
    const removal = await git.removeWorktreeByPath({ projectPath, cwd: worktreePath, cause: 'benchmark' }).catch((error: unknown) => ({ ok: false, err: errorMessage(error), removalKept: undefined }));
    if (removal.ok) continue;
    isEveryRegistrationGone = false;
    log.warn(`[race] kept the retired benchmark worktree ${worktreePath}: ${removal.removalKept ?? removal.err ?? 'git refused the removal'}`);
  }
  return isEveryRegistrationGone;
}

interface RetiredPath {
  retiredPath: string;
  kind: 'folder' | 'file';
  cause: RemovalCause;
  checkPassed: string;
}

async function sweepRetiredPath({ retiredPath, kind, cause, checkPassed }: RetiredPath, log: Pick<Console, 'warn'>): Promise<void> {
  const isPresent = await stat(retiredPath).then((stats) => (kind === 'folder' ? stats.isDirectory() : stats.isFile()), () => false);
  if (!isPresent) return;
  if (!(await recordSweptPath({ cause, kind, path: retiredPath, checksPassed: [checkPassed], log }))) return;
  await rm(retiredPath, { recursive: kind === 'folder', force: true }).catch((error: unknown) => {
    log.warn(`[retired] could not delete the retired ${kind} ${retiredPath}: ${errorMessage(error)}`);
  });
}

function retiredBenchmarkFolder(folderPath: string): RetiredPath {
  return { retiredPath: folderPath, kind: 'folder', cause: 'benchmark', checkPassed: 'benchmarks-lane-retired' };
}

async function deleteRetiredBenchmarkRuns(glimmervoidHome: string, git: RetiredWorktreeRemover, log: Pick<Console, 'warn'> = console): Promise<void> {
  await sweepRetiredPath(retiredBenchmarkFolder(path.join(glimmervoidHome, RETIRED_RUNS_FOLDER)), log);
  const suitesRoot = path.join(glimmervoidHome, SUITES_FOLDER);
  const suiteEntries = await readdir(suitesRoot, { withFileTypes: true }).catch(() => []);
  for (const suiteEntry of suiteEntries) {
    if (!suiteEntry.isDirectory()) continue;
    const suiteDir = path.join(suitesRoot, suiteEntry.name);
    for (const folderName of RETIRED_SUITE_FOLDERS) await sweepRetiredPath(retiredBenchmarkFolder(path.join(suiteDir, folderName)), log);
    if (await unregisterWorktrees(path.join(suiteDir, RETIRED_WORKTREES_FOLDER), git, log)) await sweepRetiredPath(retiredBenchmarkFolder(path.join(suiteDir, RETIRED_WORKTREES_FOLDER)), log);
  }
}

const PLAN_RECORD_FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;

async function deleteRetiredPlans(plansFolderPath: string, log: Pick<Console, 'warn'> = console): Promise<void> {
  const entries = await readdir(plansFolderPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !PLAN_RECORD_FILE_NAME.test(entry.name)) continue;
    const planPath = path.join(plansFolderPath, entry.name);
    if (!(await recordSweptPath({ cause: 'plan-review', kind: 'file', path: planPath, checksPassed: ['plan-view-retired'], log }))) continue;
    await rm(planPath, { force: true }).catch((error: unknown) => {
      log.warn(`[retired] could not delete the retired plan record ${planPath}: ${errorMessage(error)}`);
    });
  }
  if (entries.length > 0) await rmdir(plansFolderPath).catch(() => undefined);
}

function isRetiredIssuesCacheFile(fileName: string): boolean {
  if (fileName === RETIRED_ISSUES_CACHE_FILE) return true;
  if (!fileName.startsWith(`${RETIRED_ISSUES_CACHE_FILE}.`)) return false;
  return fileName.endsWith('.tmp') || fileName.includes('.corrupt-');
}

async function deleteRetiredIssuesCache(glimmervoidHome: string, log: Pick<Console, 'warn'> = console): Promise<void> {
  const entries = await readdir(glimmervoidHome, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !isRetiredIssuesCacheFile(entry.name)) continue;
    await sweepRetiredPath({ retiredPath: path.join(glimmervoidHome, entry.name), kind: 'file', cause: 'issues', checkPassed: 'issues-tab-retired' }, log);
  }
}

function isRetiredTeamReviewStateFile(fileName: string): boolean {
  if (fileName === RETIRED_TEAM_REVIEW_STATE_FILE) return true;
  if (!fileName.startsWith(`${RETIRED_TEAM_REVIEW_STATE_FILE}.`)) return false;
  return fileName.endsWith('.tmp') || fileName.includes('.corrupt-');
}

async function deleteRetiredTeamReviewData(glimmervoidHome: string, log: Pick<Console, 'warn'> = console): Promise<void> {
  const entries = await readdir(glimmervoidHome, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !isRetiredTeamReviewStateFile(entry.name)) continue;
    await sweepRetiredPath({ retiredPath: path.join(glimmervoidHome, entry.name), kind: 'file', cause: 'team-review', checkPassed: 'team-review-retired' }, log);
  }
  for (const folderName of RETIRED_TEAM_REVIEW_FOLDERS) {
    await sweepRetiredPath({ retiredPath: path.join(glimmervoidHome, folderName), kind: 'folder', cause: 'team-review', checkPassed: 'team-review-retired' }, log);
  }
}

async function deleteRetiredRemoteSessionData(glimmervoidHome: string, agentLoginsFolderPath: string, log: Pick<Console, 'warn'> = console): Promise<void> {
  await sweepRetiredPath({ retiredPath: path.join(glimmervoidHome, RETIRED_CODER_OWNED_WORKSPACES_FILE), kind: 'file', cause: 'remote-sessions', checkPassed: 'remote-coder-sessions-retired' }, log);
  await sweepRetiredPath({ retiredPath: agentLoginsFolderPath, kind: 'folder', cause: 'remote-sessions', checkPassed: 'agent-connect-retired' }, log);
}

async function deleteRetiredWargamesSeats(matchFolders: readonly string[], log: Pick<Console, 'warn'> = console): Promise<void> {
  for (const matchFolder of matchFolders) await sweepRetiredPath({ retiredPath: matchFolder, kind: 'folder', cause: 'wargames', checkPassed: 'wargames-retired' }, log);
  for (const seatsRoot of new Set(matchFolders.map((matchFolder) => path.dirname(matchFolder)))) await rmdir(seatsRoot).catch(() => undefined);
  for (const failure of await removeEveryPrivateAgentHome()) log.warn(`[retired] ${failure}`);
}

function retiredAcpHome(folderPath: string): RetiredPath {
  return { retiredPath: path.join(folderPath, RETIRED_ACP_HOME_FOLDER), kind: 'folder', cause: 'acp', checkPassed: 'acp-driver-retired' };
}

function isRealFolder(folderPath: string): Promise<boolean> {
  return lstat(folderPath).then((stats) => stats.isDirectory(), () => false);
}

async function holdsGeneratedHomeMarker(folderPath: string): Promise<boolean> {
  const markerChecks = [AGENT_HOME_SOURCES_NAME, AGENT_HOME_IN_USE_LOCK_NAME].map((markerName) => lstat(path.join(folderPath, markerName)).then(() => true, () => false));
  return (await Promise.all(markerChecks)).includes(true);
}

async function isGeneratedAcpHome(acpPath: string): Promise<boolean> {
  if (!(await isRealFolder(acpPath))) return false;
  if (await holdsGeneratedHomeMarker(acpPath)) return true;
  const entries = await readdir(acpPath, { withFileTypes: true }).catch(() => []);
  const variantChecks = entries.filter((entry) => entry.isDirectory()).map((entry) => holdsGeneratedHomeMarker(path.join(acpPath, entry.name)));
  return (await Promise.all(variantChecks)).includes(true);
}

async function realChildFolders(folderPath: string, namePrefix: string): Promise<string[]> {
  if (!(await isRealFolder(folderPath))) return [];
  const entries = await readdir(folderPath, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && entry.name.startsWith(namePrefix)).map((entry) => path.join(folderPath, entry.name));
}

async function deleteRetiredAcpHomes(glimmervoidHome: string, log: Pick<Console, 'warn'> = console): Promise<void> {
  const codexHomes = path.join(glimmervoidHome, CODEX_AGENT_HOMES_FOLDER);
  if (!(await isRealFolder(codexHomes))) return;
  const sandboxedHomes = path.join(codexHomes, SANDBOXED_HOMES_FOLDER);
  const sandboxedParents = (await isRealFolder(sandboxedHomes)) ? [sandboxedHomes, ...await realChildFolders(sandboxedHomes, SANDBOXED_ACCOUNT_HOME_PREFIX)] : [];
  for (const folderPath of [codexHomes, ...sandboxedParents]) {
    const acpHome = retiredAcpHome(folderPath);
    if (!(await isGeneratedAcpHome(acpHome.retiredPath))) continue;
    await makeFoldersWritable(acpHome.retiredPath);
    await sweepRetiredPath(acpHome, log);
  }
}

async function deleteRetiredAgentHomes(glimmervoidHome: string, log: Pick<Console, 'warn'> = console): Promise<void> {
  for (const vendor of RETIRED_AGENT_HOME_VENDORS) {
    const homePath = path.join(glimmervoidHome, AGENT_HOMES_FOLDER, vendor);
    if (!(await isRealFolder(homePath))) continue;
    await makeFoldersWritable(homePath);
    await sweepRetiredPath({ retiredPath: homePath, kind: 'folder', cause: 'retired-agent', checkPassed: 'built-in-agent-removed' }, log);
  }
}

function setupsOfRace(race: Record<string, unknown>): unknown[] {
  const spec = isRecord(race.spec) ? race.spec : {};
  const entries = [...(Array.isArray(spec.contestants) ? spec.contestants : []), ...(Array.isArray(spec.judges) ? spec.judges : []), spec.judge];
  return entries.map((entry) => (isRecord(entry) ? entry.setup : null));
}

async function moveRacesOffOpenRouter(racesFolderPath: string, log: Pick<Console, 'warn'> = console): Promise<void> {
  const names = await readdir(racesFolderPath).catch(() => []);
  for (const name of names.filter((fileName) => fileName.endsWith('.json'))) {
    const racePath = path.join(racesFolderPath, name);
    const race: unknown = await readFile(racePath, 'utf8').then((text) => JSON.parse(text), () => null);
    if (!isRecord(race)) continue;
    const droppedCount = setupsOfRace(race).filter((setup) => dropRetiredProvider(setup) !== null).length;
    if (droppedCount === 0) continue;
    await writeJsonAtomic(racePath, race).catch((error: unknown) => log.warn(`[race] could not move ${racePath} off OpenRouter: ${errorMessage(error)}`));
  }
}

export { deleteRetiredAcpHomes, moveRacesOffOpenRouter, deleteRetiredAgentHomes, deleteRetiredBenchmarkRuns, deleteRetiredIssuesCache, deleteRetiredPlans, deleteRetiredRemoteSessionData, deleteRetiredTeamReviewData, deleteRetiredWargamesSeats };
