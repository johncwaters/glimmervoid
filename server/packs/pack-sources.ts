import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PACK_FILE_NAME, PackHeader, PackSourcesFile } from '../../shared/contracts/pack.ts';
import type { PackRow, PackSourceRow } from '../../shared/contracts/control/pack-messages.ts';
import { watchTree } from '../path-watch.ts';
import type { StopWatching } from '../path-watch.ts';
import { errorMessage } from '../../shared/text.ts';
import { parseJsonOrNull } from '../core/json-core.ts';
import { firstLine } from '../core/text-core.ts';
import { keyedFramePath } from '../core/frame-capability-core.ts';
import { runGit } from '../git/git-exec.ts';
import { writeTextAtomic } from '../json-file.ts';
import { NO_OPERATOR_MCP_SERVER_NAMES, PACK_ICON_MAX_BYTES, SOURCE_ICONS_MAX_BYTES, SOURCE_PREVIEWS_MAX_BYTES, packIconDataUrl, packMcpServers, packPreviewOf, packPreviewUrl, packRow, sourcePackDetails } from './core/pack-core.ts';
import type { FramePathOf, OperatorMcpServerNames, PackPreview } from './core/pack-core.ts';
import { packSourceOf } from './core/pack-sources-core.ts';
import { PACK_MAX_TOTAL_BYTES, PACKS_DIR_NAME, readPackDir } from './pack-files.ts';
import { installPack, isInstalledCopy, readInstalledFingerprints, removeHandPlacedPack, removeInstalledPack } from './pack-install.ts';

const PACK_SOURCES_DIR_NAME = 'pack-sources';
const PACK_SOURCES_FILE_NAME = 'pack-sources.json';
export const EXAMPLES_SOURCE_SLUG = 'glimmervoid-examples';
const EXAMPLES_SOURCE_URL = 'Ships with Glimmervoid';
const EXAMPLES_FOLLOW_DEBOUNCE_MS = 1000;
const PACK_README_FILE_NAME = /^readme\.md$/i;
const PACK_README_MAX_BYTES = 32 * 1024;
const CUT_README_NOTE = '\n\nThis README is longer than 32 KB. The rest is in the pack folder.';
const GIT_TIMEOUT_MS = 120_000;
const PACK_FOLDER_MAX_DEPTH = 2;
const MAX_CHILD_FOLDERS_PER_LEVEL = 200;
const SKIPPED_FOLDER_NAMES: readonly string[] = ['node_modules'];
const SAFE_GIT_CONFIG = ['-c', `core.hooksPath=${os.devNull}`, '-c', 'core.symlinks=false', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always'];

type SourceEntry = PackSourcesFile['sources'][number];
type SourcePack = { name: string; dir: string } & ReturnType<typeof sourcePackDetails>;
type RefusedPack = { name: string; reason: string };
type FoundPacks = { packs: SourcePack[]; refused: RefusedPack[] };
type SourcePackRow = PackSourceRow['packs'][number];
type ListedSourcePack = { row: SourcePackRow; preview: PackPreview | null };
type SourceOutcome = { ok: true; text: string } | { ok: false; error: string };
type SourceUpdate = { isUpdated: boolean; text: string; enabledPacks: string[] };
type PackDetails = { ok: true; row: PackRow; readme: string | null } | { ok: false; error: string };
type GitRunner = typeof runGit;

type PackSourcesDeps = {
  homeDir: string;
  frameSecret: Buffer;
  env: NodeJS.ProcessEnv;
  examplePacksDir: string;
  log: { warn: (text: string) => void };
  packRows: () => readonly PackRow[];
  isApproved: (fingerprint: string) => boolean;
  freshOperatorMcpServerNames: () => Promise<OperatorMcpServerNames>;
  onChange: () => Promise<void> | void;
  runGitFn?: GitRunner;
};

const NO_PACKS_FOUND: FoundPacks = { packs: [], refused: [] };

function refusedPackOf(folder: string, manifest: unknown, issues: readonly { message: string }[]): RefusedPack {
  const declaredName = PackHeader.shape.name.safeParse(manifest !== null && typeof manifest === 'object' ? Reflect.get(manifest, 'name') : undefined);
  return { name: declaredName.data ?? path.basename(folder), reason: issues.map((issue) => issue.message).join('; ') };
}

function refusedText(refused: readonly RefusedPack[]): string | null {
  return refused.length === 0 ? null : refused.map(({ name, reason }) => `${name} cannot be used: ${reason}`).join('\n');
}

async function packHereIn(folder: string): Promise<FoundPacks> {
  const manifestPath = path.join(folder, PACK_FILE_NAME);
  const manifestStat = await fs.promises.lstat(manifestPath).catch(() => null);
  if (!manifestStat?.isFile() || manifestStat.size > PACK_MAX_TOTAL_BYTES) return NO_PACKS_FOUND;
  const manifestText = await fs.promises.readFile(manifestPath, 'utf8').catch(() => null);
  if (manifestText === null) return NO_PACKS_FOUND;
  const manifest = parseJsonOrNull(manifestText);
  const header = PackHeader.safeParse(manifest);
  if (!header.success) return { packs: [], refused: [refusedPackOf(folder, manifest, header.error.issues)] };
  return { packs: [{ name: header.data.name, dir: folder, ...sourcePackDetails(header.data) }], refused: [] };
}

function shownReadme(readmeBytes: Buffer): string {
  if (readmeBytes.length <= PACK_README_MAX_BYTES) return readmeBytes.toString('utf8');
  const keptBytes = readmeBytes.subarray(0, PACK_README_MAX_BYTES);
  return `${keptBytes.subarray(0, keptBytes.lastIndexOf('\n') + 1).toString('utf8')}${CUT_README_NOTE}`;
}

async function containedFileBytes(packDir: string, relativePath: string | null, maxBytes: number): Promise<Buffer | null> {
  if (relativePath === null) return null;
  const filePath = path.join(packDir, relativePath);
  const [realPackDir, realFilePath] = await Promise.all([fs.promises.realpath(packDir), fs.promises.realpath(filePath)]).catch(() => [null, null]);
  if (realPackDir === null || realFilePath === null || !realFilePath.startsWith(`${realPackDir}${path.sep}`)) return null;
  const fileStat = await fs.promises.lstat(filePath).catch(() => null);
  if (!fileStat?.isFile() || fileStat.size > maxBytes) return null;
  return fs.promises.readFile(filePath).catch(() => null);
}

async function listedSourcePacks(packs: readonly SourcePack[], enabledPacks: readonly string[], env: NodeJS.ProcessEnv, framePathOf: FramePathOf): Promise<ListedSourcePack[]> {
  const listedPacks: ListedSourcePack[] = [];
  let remainingIconBytes = SOURCE_ICONS_MAX_BYTES;
  let remainingPreviewBytes = SOURCE_PREVIEWS_MAX_BYTES;
  for (const { iconPath, ...pack } of packs) {
    const iconBytes = remainingIconBytes <= 0 ? null : await containedFileBytes(pack.dir, iconPath, PACK_ICON_MAX_BYTES);
    const isIconInBudget = iconBytes !== null && iconBytes.length <= remainingIconBytes;
    if (isIconInBudget) remainingIconBytes -= iconBytes.length;
    const read = await readPackDir(pack.dir, env);
    const preview = read.ok ? packPreviewOf(read.pack) : null;
    const isPreviewInBudget = preview !== null && preview.bytes.length <= remainingPreviewBytes;
    if (isPreviewInBudget) remainingPreviewBytes -= preview.bytes.length;
    const row = { ...pack, fingerprint: read.ok ? read.pack.fingerprint : null, isEnabled: enabledPacks.includes(pack.name), iconDataUrl: isIconInBudget ? packIconDataUrl(iconBytes) : null, previewUrl: read.ok && isPreviewInBudget ? packPreviewUrl(read.pack, framePathOf) : null };
    listedPacks.push({ row, preview: isPreviewInBudget ? preview : null });
  }
  return listedPacks;
}

async function packFoldersIn(folder: string, depth: number): Promise<FoundPacks> {
  const here = depth === 0 ? NO_PACKS_FOUND : await packHereIn(folder);
  if (depth >= PACK_FOLDER_MAX_DEPTH) return here;
  const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => []);
  const childFolders = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_FOLDER_NAMES.includes(entry.name)).slice(0, MAX_CHILD_FOLDERS_PER_LEVEL);
  const nested = await Promise.all(childFolders.map((entry) => packFoldersIn(path.join(folder, entry.name), depth + 1)));
  const found = [here, ...nested];
  const byName = (left: { name: string }, right: { name: string }) => left.name.localeCompare(right.name);
  return { packs: found.flatMap(({ packs }) => packs).sort(byName), refused: found.flatMap(({ refused }) => refused).sort(byName) };
}

function gitFailureText(step: string, error: string): string {
  return `${step} failed: ${firstLine(error) || 'git gave no reason'}`;
}

export function createPackSources({ homeDir, frameSecret, env, examplePacksDir, log, packRows, isApproved, freshOperatorMcpServerNames, onChange, runGitFn = runGit }: PackSourcesDeps) {
  const sourcesDir = path.join(homeDir, PACK_SOURCES_DIR_NAME);
  const ledgerPath = path.join(homeDir, PACK_SOURCES_FILE_NAME);
  const installDeps = { homeDir, env, packRows, isApproved };
  const envWithoutGit = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_')));
  const gitEnv: NodeJS.ProcessEnv = { ...envWithoutGit, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: sourcesDir };
  const gitOptions = (cwd: string) => ({ cwd, replaceEnv: gitEnv, timeoutMs: GIT_TIMEOUT_MS, preferStderr: true });
  const framePathOf = (innerPath: string) => keyedFramePath(frameSecret, innerPath);
  let rows: PackSourceRow[] = [];
  let previewsByFingerprint: ReadonlyMap<string, PackPreview> = new Map();
  let changes: Promise<unknown> = Promise.resolve();
  let stopExamplesWatch: StopWatching = () => {};
  let followTimer: NodeJS.Timeout | null = null;
  let lifecycle: 'running' | 'stopped' = 'running';

  const isBuiltIn = (source: SourceEntry) => source.slug === EXAMPLES_SOURCE_SLUG;
  const dirOf = (source: SourceEntry) => (isBuiltIn(source) ? examplePacksDir : path.join(sourcesDir, source.slug));

  function serialized(change: () => Promise<SourceOutcome>): Promise<SourceOutcome> {
    const running = changes.then(change).then(async (outcome) => {
      await refreshRows();
      await onChange();
      return outcome;
    });
    changes = running.catch(() => undefined);
    return running;
  }

  async function readSources(): Promise<{ ok: true; sources: SourceEntry[] } | { ok: false; error: string }> {
    const text = await fs.promises.readFile(ledgerPath, 'utf8').catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? '{}' : null));
    if (text === null) return { ok: false, error: `${ledgerPath} could not be read, so pack sources are left alone` };
    const ledger = PackSourcesFile.safeParse(parseJsonOrNull(text));
    if (!ledger.success) return { ok: false, error: `${ledgerPath} is not a valid pack sources record, so pack sources are left alone; the operator can fix or delete it` };
    const examplesSource = ledger.data.sources.find(isBuiltIn) ?? { url: EXAMPLES_SOURCE_URL, slug: EXAMPLES_SOURCE_SLUG, enabledPacks: [] };
    return { ok: true, sources: [...ledger.data.sources.filter((source) => !isBuiltIn(source)), examplesSource] };
  }

  async function writeSources(sources: readonly SourceEntry[]): Promise<void> {
    await writeTextAtomic(ledgerPath, `${JSON.stringify({ sources }, null, 2)}\n`, { mkdir: true });
  }

  async function refreshRows(): Promise<void> {
    const read = await readSources();
    if (!read.ok) {
      rows = [];
      previewsByFingerprint = new Map();
      return;
    }
    const listedSources = await Promise.all(read.sources.map(async (source) => {
      const dir = dirOf(source);
      const { packs, refused } = await packFoldersIn(dir, 0);
      const missingFix = isBuiltIn(source) ? 'this install of Glimmervoid ships no example packs' : 'remove the source and add it again';
      const missingText = await fs.promises.stat(dir).then(() => null, () => `${dir} is missing; ${missingFix}`);
      const listedPacks = await listedSourcePacks(packs, source.enabledPacks, env, framePathOf);
      const row = { url: source.url, slug: source.slug, dir, isBuiltIn: isBuiltIn(source), packs: listedPacks.map((listed) => listed.row), error: missingText ?? refusedText(refused) };
      return { row, listedPacks };
    }));
    rows = listedSources.map((listed) => listed.row);
    previewsByFingerprint = new Map(listedSources.flatMap(({ listedPacks }) => listedPacks).flatMap(({ row, preview }) => (row.fingerprint === null || preview === null ? [] : [[row.fingerprint, preview] as const])));
  }

  function servablePreview(fingerprint: string, filePath: string): Buffer | null {
    const preview = previewsByFingerprint.get(fingerprint);
    return preview?.filePath === filePath ? preview.bytes : null;
  }

  async function withSource(slug: string, act: (source: SourceEntry, sources: SourceEntry[]) => Promise<SourceOutcome>): Promise<SourceOutcome> {
    const read = await readSources();
    if (!read.ok) return read;
    const source = read.sources.find((candidate) => candidate.slug === slug);
    if (!source) return { ok: false, error: `No pack source ${slug}; list them in the Packs tab` };
    return act(source, read.sources);
  }

  async function addNow(requestedUrl: string): Promise<SourceOutcome> {
    const target = packSourceOf(requestedUrl);
    if (!target.ok) return target;
    const read = await readSources();
    if (!read.ok) return read;
    if (read.sources.some((source) => source.slug === target.slug)) return { ok: false, error: `${target.url} is already a pack source; update it instead` };
    const cloneDir = path.join(sourcesDir, target.slug);
    await fs.promises.mkdir(sourcesDir, { recursive: true });
    await fs.promises.rm(cloneDir, { recursive: true, force: true });
    const cloned = await runGitFn([...SAFE_GIT_CONFIG, 'clone', '--depth', '1', '--single-branch', '--no-tags', '--', target.url, cloneDir], gitOptions(sourcesDir));
    if (!cloned.ok) {
      await fs.promises.rm(cloneDir, { recursive: true, force: true });
      return { ok: false, error: gitFailureText(`git clone ${target.url}`, cloned.err) };
    }
    await writeSources([...read.sources, { url: target.url, slug: target.slug, enabledPacks: [] }]);
    const { packs, refused } = await packFoldersIn(cloneDir, 0);
    const packsText = packs.length === 0 ? 'it holds no pack folders' : `its packs: ${packs.map((pack) => pack.name).join(', ')}`;
    return { ok: true, text: `Added the pack source ${target.slug} from ${target.url}; ${packsText}. Each stays off until the operator installs it from its page in the Packs tab.${refused.length === 0 ? '' : `\n${refusedText(refused)}`}` };
  }

  async function isInstalledCopyCurrent(pack: SourcePack, installedFingerprints: Readonly<Record<string, string>> | null): Promise<boolean> {
    const recordedFingerprint = installedFingerprints?.[pack.name];
    if (recordedFingerprint === undefined) return false;
    const read = await readPackDir(pack.dir, env);
    return read.ok && read.pack.fingerprint === recordedFingerprint;
  }

  async function isGlimmervoidInstall(packName: string): Promise<boolean> {
    return isInstalledCopy(path.join(homeDir, PACKS_DIR_NAME, packName), (await readInstalledFingerprints(homeDir))?.[packName]);
  }

  async function withFollowedFingerprints(source: SourceEntry, enabledPacks: readonly string[]): Promise<SourceEntry> {
    if (!isBuiltIn(source)) return { ...source, enabledPacks: [...enabledPacks] };
    const installedFingerprints = (await readInstalledFingerprints(homeDir)) ?? {};
    const followed = enabledPacks.flatMap((name) => (installedFingerprints[name] === undefined ? [] : [[name, installedFingerprints[name]] as const]));
    return { ...source, enabledPacks: [...enabledPacks], installedFingerprintsByName: Object.fromEntries(followed) };
  }

  async function reinstallEnabled(source: SourceEntry, isOnlyChanged: boolean): Promise<{ isComplete: boolean; lines: string[]; enabledPacks: string[] }> {
    const { packs, refused } = await packFoldersIn(dirOf(source), 0);
    const installedFingerprints = isOnlyChanged ? await readInstalledFingerprints(homeDir) : null;
    const lines: string[] = [];
    const enabledPacks: string[] = [];
    let isComplete = true;
    for (const name of source.enabledPacks) {
      const installedCheck = await fs.promises.lstat(path.join(homeDir, PACKS_DIR_NAME, name)).then(() => 'present' as const, (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? 'removed' as const : errorMessage(error)));
      if (installedCheck !== 'present' && installedCheck !== 'removed') {
        enabledPacks.push(name);
        isComplete = false;
        lines.push(`${name} was not reinstalled, because its installed folder could not be read: ${installedCheck}`);
        continue;
      }
      if (installedCheck === 'removed') {
        lines.push(`${name} was removed since it was enabled, so it is off now and not reinstalled`);
        continue;
      }
      const followedFingerprint = source.installedFingerprintsByName?.[name];
      if (isOnlyChanged && followedFingerprint !== undefined && installedFingerprints?.[name] !== followedFingerprint) {
        lines.push(`${name} was replaced by another install, so it is off here and no longer follows Glimmervoid`);
        continue;
      }
      enabledPacks.push(name);
      const pack = packs.find((candidate) => candidate.name === name);
      const refusal = refused.find((candidate) => candidate.name === name);
      if (!pack && refusal) {
        isComplete = false;
        lines.push(`${name} was not reinstalled: ${refusal.reason}`);
        continue;
      }
      if (!pack) {
        lines.push(`${name} is gone from the source; its installed copy stays until removed`);
        continue;
      }
      if (isOnlyChanged && await isInstalledCopyCurrent(pack, installedFingerprints)) continue;
      const installed = await installPack(pack.dir, installDeps);
      if (!installed.ok) isComplete = false;
      lines.push(installed.ok ? `${name} reinstalled; it waits for approval again if any file changed` : `${name} was not reinstalled: ${installed.error}`);
    }
    return { isComplete, lines, enabledPacks };
  }

  async function isOwnClone(cloneDir: string): Promise<boolean> {
    const cloneStat = await fs.promises.lstat(cloneDir).catch(() => null);
    if (!cloneStat?.isDirectory()) return false;
    const gitStat = await fs.promises.lstat(path.join(cloneDir, '.git')).catch(() => null);
    if (!gitStat?.isDirectory()) return false;
    const realSourcesDir = await fs.promises.realpath(sourcesDir).catch(() => null);
    const realCloneDir = await fs.promises.realpath(cloneDir).catch(() => null);
    return realSourcesDir !== null && realCloneDir !== null && path.dirname(realCloneDir) === realSourcesDir;
  }

  async function updateOne(source: SourceEntry): Promise<SourceUpdate> {
    const cloneDir = path.join(sourcesDir, source.slug);
    if (!await isOwnClone(cloneDir)) return { isUpdated: false, enabledPacks: source.enabledPacks, text: `${source.slug}: ${cloneDir} is not the clone Glimmervoid made; remove the source and add it again` };
    const cloneGit = [...SAFE_GIT_CONFIG, `--git-dir=${path.join(cloneDir, '.git')}`, `--work-tree=${cloneDir}`];
    const fetched = await runGitFn([...cloneGit, 'fetch', '--depth', '1', '--no-tags', 'origin', 'HEAD'], gitOptions(cloneDir));
    if (!fetched.ok) return { isUpdated: false, enabledPacks: source.enabledPacks, text: `${source.slug}: ${gitFailureText('git fetch', fetched.err)}` };
    const reset = await runGitFn([...cloneGit, 'reset', '--hard', 'FETCH_HEAD'], gitOptions(cloneDir));
    if (!reset.ok) return { isUpdated: false, enabledPacks: source.enabledPacks, text: `${source.slug}: ${gitFailureText('git reset', reset.err)}` };
    const reinstalled = await reinstallEnabled(source, false);
    return { isUpdated: reinstalled.isComplete, enabledPacks: reinstalled.enabledPacks, text: [`${source.slug}: updated from ${source.url}`, ...reinstalled.lines.map((line) => `  ${line}`)].join('\n') };
  }

  async function updateNow(slug: string | null): Promise<SourceOutcome> {
    const read = await readSources();
    if (!read.ok) return read;
    if (slug === EXAMPLES_SOURCE_SLUG) return { ok: false, error: 'Glimmervoid examples follow Glimmervoid itself, so there is nothing to pull' };
    const chosen = slug === null ? read.sources.filter((source) => !isBuiltIn(source)) : read.sources.filter((source) => source.slug === slug);
    if (chosen.length === 0) return { ok: false, error: slug === null ? 'There are no pack sources to update' : `No pack source ${slug}` };
    const enabledPacksBySlug = new Map<string, string[]>();
    const updates: SourceUpdate[] = [];
    for (const source of chosen) {
      const update = await updateOne(source);
      enabledPacksBySlug.set(source.slug, update.enabledPacks);
      updates.push(update);
    }
    await writeSources(read.sources.map((source) => ({ ...source, enabledPacks: enabledPacksBySlug.get(source.slug) ?? source.enabledPacks })));
    const text = updates.map((update) => update.text).join('\n');
    return updates.every((update) => update.isUpdated) ? { ok: true, text } : { ok: false, error: text };
  }

  function enableNow(slug: string, packName: string, isEnabled: boolean): Promise<SourceOutcome> {
    return withSource(slug, async (source, sources) => {
      const pack = (await packFoldersIn(dirOf(source), 0)).packs.find((candidate) => candidate.name === packName);
      if (isEnabled && !pack) return { ok: false, error: `${slug} has no pack named ${packName}` };
      const isOwned = source.enabledPacks.includes(packName);
      if (!isEnabled && !isOwned) return { ok: true, text: `${packName} is already off` };
      const otherOwner = sources.find((candidate) => candidate.slug !== slug && candidate.enabledPacks.includes(packName));
      if (isEnabled && otherOwner) return { ok: false, error: `${packName} is already enabled from ${otherOwner.url}; turn it off there first` };
      const installedDir = path.join(homeDir, PACKS_DIR_NAME, packName);
      const isPlacedElsewhere = isEnabled && !isOwned && await fs.promises.lstat(installedDir).then(() => true, () => false);
      const isInstalledByGlimmervoid = isPlacedElsewhere && await isGlimmervoidInstall(packName);
      if (isPlacedElsewhere && !isInstalledByGlimmervoid) return { ok: false, error: `${installedDir} was placed by hand, so it is left alone; remove it with Remove folder on its row above, then enable again` };
      if (isPlacedElsewhere && !isBuiltIn(source)) return { ok: false, error: `${packName} is already installed outside this source; remove it first with glimmervoid packs remove ${packName}` };
      const outcome = isEnabled && pack ? await installPack(pack.dir, installDeps) : await removeInstalledPack(packName, homeDir);
      if (!outcome.ok && isEnabled) return outcome;
      const enabledPacks = isEnabled ? [...new Set([...source.enabledPacks, packName])] : source.enabledPacks.filter((name) => name !== packName);
      const updatedSource = await withFollowedFingerprints(source, enabledPacks);
      await writeSources(sources.map((candidate) => (candidate.slug === slug ? updatedSource : candidate)));
      if (isEnabled) return { ok: true, text: `Installed ${packName} from ${slug}; it waits for approval` };
      return { ok: true, text: outcome.ok ? `Removed ${packName}` : `${packName} is off; ${outcome.error}` };
    });
  }

  async function details(slug: string | null, packName: string): Promise<PackDetails> {
    const listedPacks = slug === null ? packRows() : rows.find((source) => source.slug === slug)?.packs;
    const packDir = listedPacks?.find((pack) => pack.name === packName)?.dir;
    if (packDir === undefined) return { ok: false, error: `No pack named ${packName} ${slug === null ? 'is installed' : `in ${slug}`}` };
    const read = await readPackDir(packDir, env);
    const approvedFingerprints = new Set(read.ok && isApproved(read.pack.fingerprint) ? [read.pack.fingerprint] : []);
    const operatorServerNames = read.ok && packMcpServers(read.pack).length > 0 ? await freshOperatorMcpServerNames() : NO_OPERATOR_MCP_SERVER_NAMES;
    const readmePath = read.ok ? [...read.pack.filesByPath.keys()].find((filePath) => PACK_README_FILE_NAME.test(filePath)) : undefined;
    const readmeBytes = read.ok && readmePath !== undefined ? read.pack.filesByPath.get(readmePath) : undefined;
    return { ok: true, row: packRow(packDir, read, approvedFingerprints, false, operatorServerNames, framePathOf), readme: readmeBytes === undefined ? null : shownReadme(readmeBytes) };
  }

  function removeNow(slug: string): Promise<SourceOutcome> {
    return withSource(slug, async (source, sources) => {
      if (isBuiltIn(source)) return { ok: false, error: 'Glimmervoid examples ship with Glimmervoid and stay listed; turn off the packs you do not want instead' };
      const notes: string[] = [];
      for (const name of source.enabledPacks) {
        const removed = await removeInstalledPack(name, homeDir);
        if (!removed.ok) notes.push(removed.error);
      }
      try {
        await fs.promises.rm(path.join(sourcesDir, slug), { recursive: true, force: true });
      } catch (error: unknown) {
        return { ok: false, error: `Could not delete ${path.join(sourcesDir, slug)}: ${errorMessage(error)}` };
      }
      await writeSources(sources.filter((candidate) => candidate.slug !== slug));
      return { ok: true, text: [`Removed the pack source ${slug}`, ...notes].join('; ') };
    });
  }

  function followExamplesNow(): Promise<SourceOutcome> {
    return withSource(EXAMPLES_SOURCE_SLUG, async (source, sources) => {
      if (source.enabledPacks.length === 0) return { ok: true, text: '' };
      const followed = await reinstallEnabled(source, true);
      const updatedSource = await withFollowedFingerprints(source, followed.enabledPacks);
      if (JSON.stringify(updatedSource) !== JSON.stringify(source)) await writeSources(sources.map((candidate) => (isBuiltIn(candidate) ? updatedSource : candidate)));
      const text = followed.lines.join('\n');
      return followed.isComplete ? { ok: true, text } : { ok: false, error: text };
    });
  }

  async function followExamples(): Promise<SourceOutcome> {
    const outcome = await serialized(followExamplesNow).catch((error: unknown): SourceOutcome => ({ ok: false, error: errorMessage(error) }));
    if (!outcome.ok) log.warn(`[packs] could not follow the Glimmervoid examples: ${outcome.error}`);
    return outcome;
  }

  function scheduleFollow(): void {
    if (lifecycle === 'stopped') return;
    if (followTimer) clearTimeout(followTimer);
    followTimer = setTimeout(() => {
      followTimer = null;
      void followExamples();
    }, EXAMPLES_FOLLOW_DEBOUNCE_MS);
  }

  function watchExamples(): void {
    stopExamplesWatch();
    if (lifecycle === 'stopped') return;
    stopExamplesWatch = watchTree(examplePacksDir, scheduleFollow, { onUnwatchable: (target, reason) => log.warn(`[packs] could not watch ${target}: ${reason}`) });
  }

  return {
    start: async () => {
      const outcome = await followExamples();
      watchExamples();
      return outcome;
    },
    stop: () => {
      lifecycle = 'stopped';
      if (followTimer) clearTimeout(followTimer);
      followTimer = null;
      stopExamplesWatch();
      stopExamplesWatch = () => {};
    },
    rows: (): readonly PackSourceRow[] => rows,
    servablePreview,
    details,
    add: (url: string) => serialized(() => addNow(url)),
    update: (slug: string | null) => serialized(() => updateNow(slug)),
    setPackEnabled: (slug: string, packName: string, isEnabled: boolean) => serialized(() => enableNow(slug, packName, isEnabled)),
    removeHandPlacedFolder: (packDir: string) => serialized(async () => {
      const removed = await removeHandPlacedPack(packDir, homeDir, env);
      return removed.ok ? { ok: true, text: `Removed ${removed.dir}` } : removed;
    }),
    remove: (slug: string) => serialized(() => removeNow(slug)),
  };
}

export type PackSources = ReturnType<typeof createPackSources>;
