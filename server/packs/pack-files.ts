import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PACK_DIR_PLACEHOLDER, PACK_FILE_NAME, PACK_SECTION_NAMES, PackAgent, PackAgentClis, PackHeader, PackHooks, PackLaunchers, PackMcp, PackPanel, PackPrFlows, PackEngine, PackJobs, PackSessions, PackSettings, PackStatus, PackUi, PackWorkers, PacksState } from '../../shared/contracts/pack.ts';
import { PackGlimmervoidFloor } from '../../shared/contracts/pr-flows.ts';
import type { PackHook, PackJob, PackOnDisk, PackSection, PackSetting, PackWorker } from '../../shared/contracts/pack.ts';
import { withoutGlimmervoidSecrets } from '../../session/core/spawn-env.ts';
import { errorMessage } from '../../shared/text.ts';
import { parseJsonOrNull } from '../core/json-core.ts';
import { packCommandRefsOf, packPreviewDataUrl, workerPromptSettingKeys } from './core/pack-core.ts';
import type { z } from 'zod';
import { firstCommandOnPath } from '../stable-node-path.ts';
import { packageVersion, runtimeMode } from '../runtime-paths.ts';
import { compareReleaseVersions } from '../../shared/build-channel.ts';

export const PACK_MAX_TOTAL_BYTES = 1024 * 1024;
export const PACKS_DIR_NAME = 'packs';
const PACKS_STATE_FILE_NAME = 'packs-state.json';

export async function pathExists(target: string): Promise<boolean> {
  return fs.promises.lstat(target).then(() => true, () => false);
}

export function packsStatePath(homeDir: string): string {
  return path.join(homeDir, PACKS_STATE_FILE_NAME);
}

export function packLauncherRunsPath(homeDir: string): string {
  return path.join(homeDir, 'pack-launcher-runs.json');
}

export function readApprovedPackFingerprints(homeDir: string): Set<string> {
  const statePath = packsStatePath(homeDir);
  if (!fs.existsSync(statePath)) return new Set();
  return new Set(PacksState.safeParse(parseJsonOrNull(fs.readFileSync(statePath, 'utf8'))).data?.approvedFingerprints ?? []);
}

export type PackRead = { ok: true; pack: PackOnDisk } | { ok: false; errors: string[]; filesByPath?: ReadonlyMap<string, Buffer>; header?: PackHeader };
type PackFilesRead = { ok: true; filesByPath: Map<string, Buffer>; errors: string[] } | { ok: false; error: string };

function sha256(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function readPackFiles(packDir: string): Promise<PackFilesRead> {
  const filesByPath = new Map<string, Buffer>();
  const errors: string[] = [];
  const pendingDirs = [''];
  let totalBytes = 0;
  while (pendingDirs.length > 0) {
    const relativeDir = pendingDirs.pop() ?? '';
    for (const entry of await fs.promises.readdir(path.join(packDir, relativeDir), { withFileTypes: true })) {
      const relativePath = path.posix.join(relativeDir, entry.name);
      if (entry.isSymbolicLink()) {
        errors.push(`${relativePath} is a symlink, and a pack holds only its own files`);
        continue;
      }
      if (entry.isDirectory()) {
        pendingDirs.push(relativePath);
        continue;
      }
      if (!entry.isFile()) {
        errors.push(`${relativePath} is not a regular file`);
        continue;
      }
      totalBytes += (await fs.promises.lstat(path.join(packDir, relativePath))).size;
      if (totalBytes > PACK_MAX_TOTAL_BYTES) return { ok: false, error: 'the pack is over 1 MiB' };
      filesByPath.set(relativePath, await fs.promises.readFile(path.join(packDir, relativePath)));
    }
  }
  return { ok: true, filesByPath, errors };
}

function packFingerprint(filesByPath: ReadonlyMap<string, Buffer>): string {
  const fileHashes = [...filesByPath].map(([relativePath, bytes]) => [relativePath, sha256(bytes)]).sort(([left = ''], [right = '']) => left.localeCompare(right));
  return sha256(JSON.stringify(fileHashes));
}

async function missingRequires(requires: PackHeader['requires'], env: NodeJS.ProcessEnv): Promise<string[]> {
  const commandEnv = withoutGlimmervoidSecrets(env);
  const missingPrograms: string[] = [];
  for (const program of requires.programs) {
    if (await firstCommandOnPath(program, env) === null) missingPrograms.push(`program ${program}`);
  }
  return [...requires.env.filter((name) => !commandEnv[name]).map((name) => `env ${name}`), ...missingPrograms, ...missingGlimmervoid(requires.glimmervoid)];
}

function missingGlimmervoid(oldestVersion: string | undefined): string[] {
  if (oldestVersion === undefined) return [];
  const doesRunCodeAheadOfPackageVersion = runtimeMode === 'source';
  if (doesRunCodeAheadOfPackageVersion) return [];
  return compareReleaseVersions(packageVersion(), oldestVersion) < 0 ? [`glimmervoid ${oldestVersion} or newer`] : [];
}

function previewDataUrlOf(previewPath: string | undefined, filesByPath: ReadonlyMap<string, Buffer>): string | null {
  const previewBytes = previewPath === undefined ? undefined : filesByPath.get(previewPath);
  return previewBytes === undefined ? null : packPreviewDataUrl(previewBytes);
}

function missingPanelFiles(panel: z.infer<typeof PackPanel>, index: number, filesByPath: ReadonlyMap<string, Buffer>): string[] {
  return [panel.entry, ...(panel.icon ? [panel.icon] : [])]
    .filter((filePath) => filePath.startsWith('..') || !filesByPath.has(filePath))
    .map((filePath) => `${PACK_FILE_NAME} ui.panels.${index}: ${filePath} is not a file in the pack`);
}

function rawPanels(rawUi: unknown): unknown[] {
  if (rawUi === null || typeof rawUi !== 'object' || !('panels' in rawUi) || !Array.isArray(rawUi.panels)) return [];
  return rawUi.panels;
}

export function declaredPanels(rawUi: unknown): z.infer<typeof PackPanel>[] {
  return validRawPanels(rawUi).map(({ panel }) => panel);
}

function validRawPanels(rawUi: unknown): { index: number; panel: z.infer<typeof PackPanel> }[] {
  return rawPanels(rawUi).flatMap((rawPanel, index) => {
    const panel = PackPanel.safeParse(rawPanel);
    return panel.success ? [{ index, panel: panel.data }] : [];
  });
}

function withPanelFilesPresent(ui: PackSection<PackUi> | null, rawUi: unknown, filesByPath: ReadonlyMap<string, Buffer>): PackSection<PackUi> | null {
  if (ui === null) return null;
  const missing = validRawPanels(rawUi).flatMap(({ index, panel }) => missingPanelFiles(panel, index, filesByPath));
  if (!ui.ok) return { ok: false, errors: [...ui.errors, ...missing] };
  return missing.length === 0 ? ui : { ok: false, errors: missing };
}

function missingAgentFiles(agent: PackAgent, filesByPath: ReadonlyMap<string, Buffer>): string[] {
  const contextErrors = agent.context === undefined || filesByPath.has(agent.context) ? [] : [`${PACK_FILE_NAME} agent.context: ${agent.context} is not a file in the pack`];
  const skillErrors = agent.skills.filter((skillFolder) => !filesByPath.has(`${skillFolder}/SKILL.md`)).map((skillFolder) => `${PACK_FILE_NAME} agent.skills: ${skillFolder} holds no SKILL.md`);
  return [...contextErrors, ...skillErrors];
}

function withAgentFilesPresent(agent: PackSection<PackAgent> | null, filesByPath: ReadonlyMap<string, Buffer>): PackSection<PackAgent> | null {
  if (agent === null || !agent.ok) return agent;
  const missing = missingAgentFiles(agent.value, filesByPath);
  return missing.length === 0 ? agent : { ok: false, errors: missing };
}

const PACK_DIR_FILE_PATTERN = new RegExp(`${PACK_DIR_PLACEHOLDER.replace(/[{}]/g, '\\$&')}[\\\\/]([^\\s"'=;,:)]+)`, 'g');

function packFilesNamedBy(command: readonly string[]): string[] {
  return command.flatMap((word) => [...word.matchAll(PACK_DIR_FILE_PATTERN)].map((match) => path.posix.normalize((match[1] ?? '').replace(/\\/g, '/'))));
}

function packProgramErrors(command: readonly string[], index: number): string[] {
  if (!(command[0] ?? '').includes(PACK_DIR_PLACEHOLDER)) return [];
  return [`${PACK_FILE_NAME} hooks.${index}.command: the program cannot be a pack file, since the approved copy is not executable; run it through its interpreter, such as ["node", "${PACK_DIR_PLACEHOLDER}/hooks/check.mjs"]`];
}

function withHookFilesPresent(hooks: PackSection<PackHook[]> | null, filesByPath: ReadonlyMap<string, Buffer>): PackSection<PackHook[]> | null {
  if (hooks === null || !hooks.ok) return hooks;
  const errors = hooks.value.flatMap((hook, index) => [
    ...packProgramErrors(hook.command, index),
    ...packFilesNamedBy(hook.command)
      .filter((filePath) => !filesByPath.has(filePath))
      .map((filePath) => `${PACK_FILE_NAME} hooks.${index}.command: ${PACK_DIR_PLACEHOLDER}/${filePath} is not a file in the pack`),
  ]);
  return errors.length === 0 ? hooks : { ok: false, errors };
}

function withJobsStarted(jobs: PackSection<PackJob[]> | null, hasEngine: boolean): PackSection<PackJob[]> | null {
  if (jobs === null || !jobs.ok || hasEngine) return jobs;
  const errors = jobs.value.flatMap((job, index) => (job.schedule === undefined ? [`${PACK_FILE_NAME} jobs.${index}.schedule: ${job.id} has no schedule and the pack has no engine, so nothing would start it`] : []));
  return errors.length === 0 ? jobs : { ok: false, errors };
}

const VISIBLE_PROMPT_PATTERN = /^(?:(?!\p{Default_Ignorable_Code_Point})\P{C}|[\r\n\t])*$/u;

function withWorkersReady(workers: PackSection<PackWorker[]> | null, { hasEngine, settings, filesByPath }: { hasEngine: boolean; settings: PackSection<PackSetting[]> | null; filesByPath: ReadonlyMap<string, Buffer> }): PackSection<PackWorker[]> | null {
  if (workers === null || !workers.ok) return workers;
  if (!hasEngine) return { ok: false, errors: [`${PACK_FILE_NAME} workers: the pack has no engine, so nothing would start them`] };
  const promptKeys = new Set(settings?.ok === true ? settings.value.filter((setting) => setting.kind === 'text' && setting.commands.length === 0).map((setting) => setting.key) : []);
  const errors = workers.value.flatMap((worker, index) => {
    const promptFile = filesByPath.get(worker.prompt);
    if (!promptFile) return [`${PACK_FILE_NAME} workers.${index}.prompt: ${worker.prompt} is not a file in the pack`];
    const promptText = promptFile.toString('utf8');
    if (!VISIBLE_PROMPT_PATTERN.test(promptText)) return [`${PACK_FILE_NAME} workers.${index}.prompt: ${worker.prompt} holds a control, format or invisible character, so the operator could not see all the worker gets`];
    return workerPromptSettingKeys(promptText)
      .filter((key) => !promptKeys.has(key))
      .map((key) => `${PACK_FILE_NAME} workers.${index}.prompt: ${worker.prompt} holds {${key}}, which is not a text setting that lists no command`);
  });
  return errors.length === 0 ? workers : { ok: false, errors };
}

function withSettingCommandsDeclared(settings: PackSection<PackSetting[]> | null, prFlows: PackSection<PackPrFlows> | null, jobs: PackSection<PackJob[]> | null): PackSection<PackSetting[]> | null {
  if (settings === null || !settings.ok) return settings;
  const declaredRefs = new Set(packCommandRefsOf(prFlows?.ok === true ? prFlows.value : null, jobs?.ok === true ? jobs.value : []));
  const errors = settings.value.flatMap((setting, index) => setting.commands
    .filter((commandRef) => !declaredRefs.has(commandRef))
    .map((commandRef) => `${PACK_FILE_NAME} settings.${index}.commands: ${commandRef} names no command in this pack`));
  return errors.length === 0 ? settings : { ok: false, errors };
}

function manifestJson(manifest: Buffer): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(manifest.toString('utf8')) };
  } catch (error) {
    return { ok: false, error: `${PACK_FILE_NAME} is not valid JSON: ${errorMessage(error)}` };
  }
}

function sectionErrors(section: PackSection<unknown> | null): string[] {
  return section && !section.ok ? section.errors : [];
}

function issueLines(error: z.ZodError, sectionLabel: string): string[] {
  return error.issues.map((issue) => `${[sectionLabel, ...issue.path.map(String)].join('.')}: ${issue.message}`);
}

function parseSection<Value>(schema: z.ZodType<Value>, raw: unknown, sectionName: string): PackSection<Value> | null {
  if (raw === undefined) return null;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, errors: issueLines(parsed.error, `${PACK_FILE_NAME} ${sectionName}`) };
}

async function readPackDirUnguarded(packDir: string, env: NodeJS.ProcessEnv): Promise<PackRead> {
  if (/[{}]/.test(packDir)) return { ok: false, errors: [`${packDir} has { or } in its path, which a command placeholder would misread`] };
  const stats = await fs.promises.lstat(packDir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) return { ok: false, errors: [`${packDir} is not a directory; a symlinked pack is refused`] };
  const read = await readPackFiles(packDir);
  if (!read.ok) return { ok: false, errors: [read.error] };
  const manifest = read.filesByPath.get(PACK_FILE_NAME);
  const { filesByPath } = read;
  if (!manifest) return { ok: false, errors: [...read.errors, `there is no ${PACK_FILE_NAME}`], filesByPath };
  const manifestValue = manifestJson(manifest);
  if (!manifestValue.ok) return { ok: false, errors: [...read.errors, manifestValue.error], filesByPath };
  const header = PackHeader.safeParse(manifestValue.value);
  const unmetGlimmervoid = missingGlimmervoid(PackGlimmervoidFloor.safeParse(manifestValue.value).data?.requires.glimmervoid);
  if (!header.success && unmetGlimmervoid.length > 0) return { ok: false, errors: unmetGlimmervoid.map((need) => `this pack needs ${need}`), filesByPath };
  if (!header.success) return { ok: false, errors: [...read.errors, ...header.error.issues.map((issue) => `${PACK_FILE_NAME} ${issue.path.join('.') || '(root)'}: ${issue.message}`)], filesByPath };
  const prFlows = parseSection(PackPrFlows, header.data.prFlows, 'prFlows');
  const ui = withPanelFilesPresent(parseSection(PackUi, header.data.ui, 'ui'), header.data.ui, read.filesByPath);
  const launchers = parseSection(PackLaunchers, header.data.launchers, 'launchers');
  const sessions = parseSection(PackSessions, header.data.sessions, 'sessions');
  const status = parseSection(PackStatus, header.data.status, 'status');
  const agent = withAgentFilesPresent(parseSection(PackAgent, header.data.agent, 'agent'), read.filesByPath);
  const agentClis = parseSection(PackAgentClis, header.data.agentClis, 'agentClis');
  const mcp = parseSection(PackMcp, header.data.mcp, 'mcp');
  const hooks = withHookFilesPresent(parseSection(PackHooks, header.data.hooks, 'hooks'), read.filesByPath);
  const engine = parseSection(PackEngine, header.data.engine, 'engine');
  const jobs = withJobsStarted(parseSection(PackJobs, header.data.jobs, 'jobs'), header.data.engine !== undefined);
  const settings = withSettingCommandsDeclared(parseSection(PackSettings, header.data.settings, 'settings'), prFlows, jobs);
  if (header.data.preview !== undefined && !read.filesByPath.has(header.data.preview)) read.errors.push(`${PACK_FILE_NAME} preview: ${header.data.preview} is not a file in the pack`);
  const workers = withWorkersReady(parseSection(PackWorkers, header.data.workers, 'workers'), { hasEngine: header.data.engine !== undefined, settings, filesByPath: read.filesByPath });
  const sections = { prFlows, ui, launchers, sessions, status, agent, agentClis, mcp, hooks, settings, jobs, engine, workers };
  if (read.errors.length > 0) return { ok: false, errors: [...read.errors, ...PACK_SECTION_NAMES.map((name) => sections[name]).flatMap(sectionErrors)], filesByPath, header: header.data };
  return {
    ok: true,
    pack: {
      dir: packDir, header: header.data, fingerprint: packFingerprint(read.filesByPath), filesByPath: read.filesByPath,
      ...sections, missingRequires: await missingRequires(header.data.requires, env),
      previewDataUrl: previewDataUrlOf(header.data.preview, read.filesByPath),
    },
  };
}

export async function readPackDir(packDir: string, env: NodeJS.ProcessEnv): Promise<PackRead> {
  const absoluteDir = path.resolve(packDir);
  try {
    return await readPackDirUnguarded(absoluteDir, env);
  } catch (error) {
    return { ok: false, errors: [`could not read ${absoluteDir}: ${errorMessage(error)}`] };
  }
}

export async function packFilesFingerprint(packDir: string): Promise<string | null> {
  const stats = await fs.promises.lstat(packDir).catch(() => null);
  if (!stats?.isDirectory()) return null;
  const read = await readPackFiles(packDir).catch(() => null);
  return read?.ok && read.errors.length === 0 ? packFingerprint(read.filesByPath) : null;
}

export async function packDirsUnder(homeDir: string): Promise<{ packDirs: string[]; warning: string | null }> {
  const packsDir = path.join(homeDir, PACKS_DIR_NAME);
  const entries = await fs.promises.readdir(packsDir, { withFileTypes: true }).then(
    (dirEntries) => ({ ok: true as const, dirEntries }),
    (error: NodeJS.ErrnoException) => ({ ok: false as const, error }),
  );
  if (!entries.ok && entries.error.code === 'ENOENT') return { packDirs: [], warning: null };
  if (!entries.ok) return { packDirs: [], warning: `The packs folder ${packsDir} could not be read, so its packs were skipped: ${errorMessage(entries.error)}` };
  const packDirs: string[] = [];
  for (const entry of entries.dirEntries) {
    const packDir = path.join(packsDir, entry.name);
    const hasManifest = await fs.promises.access(path.join(packDir, PACK_FILE_NAME)).then(() => true, () => false);
    if (hasManifest) packDirs.push(packDir);
  }
  return { packDirs: packDirs.sort(), warning: null };
}
