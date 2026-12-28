import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { PackRow, PackSourceRow, PacksStatus } from '../../shared/contracts/control/pack-messages.ts';
import { PACK_FILE_NAME, PacksState } from '../../shared/contracts/pack.ts';
import type { PackMcpServer, PackOnDisk } from '../../shared/contracts/pack.ts';
import { isBuiltInAgentId } from '../../session/adapters/index.ts';
import { watchPath, watchTree } from '../path-watch.ts';
import type { StopWatching } from '../path-watch.ts';
import { errorMessage } from '../../shared/text.ts';
import { loadJsonStateFile, writeTextAtomic } from '../json-file.ts';
import type { ProviderStatus } from '../../shared/contracts/pack-bridge.ts';
import { NO_OPERATOR_MCP_SERVER_NAMES } from './core/operator-mcp-names-core.ts';
import type { OperatorMcpServerNames } from './core/operator-mcp-names-core.ts';
import { agentCliClashWarnings, packAgentClis, packAgentContributions, statusUrlsOf, approvedLauncher, approvedPanel, approvedPackPanels, approvedPackThemes, launcherProjects, packMcpServers, packMcpServersForAgent, packPreviewOf, packRow, pendingPackNote, scheduledEntries } from './core/pack-core.ts';
import { automaticLaunchers, buttonLaunchers, unmatchedScheduleWarnings } from './core/launcher-status-core.ts';
import type { LauncherLookups } from './core/launcher-status-core.ts';
import type { ScheduledPackEntry } from './core/pack-core.ts';
import { readCodexOperatorServerNames, readOperatorMcpServerNames } from './operator-mcp-servers.ts';
import { servedPackFile } from './core/pack-page-core.ts';
import { PACKS_DIR_NAME, packDirsUnder, readPackDir } from './pack-files.ts';
import { PACKS_INSTALLED_FILE_NAME, readInstalledFingerprints } from './pack-install.ts';

const PACK_RELOAD_DEBOUNCE_MS = 300;

type PackRead = Awaited<ReturnType<typeof readPackDir>>;
type PackStoreLogger = { warn: (...parts: unknown[]) => void };
type ApprovedPacks = { packs: PackOnDisk[]; warnings: string[] };
type ListedPathsReader = () => Promise<readonly string[]>;
type PackApproveResult = { ok: true } | { ok: false; error: string };

export type PackStore = EventEmitter & {
  start(readListedPaths?: ListedPathsReader): Promise<void>;
  loadAtBoot(readListedPaths: ListedPathsReader): Promise<void>;
  stop(): void;
  rescanHomePacks(): Promise<void>;
  setListedPaths(listedPaths: readonly string[]): void;
  statusFrame(): PacksStatus;
  servableFile(packName: string, fingerprint: string, filePath: string): Buffer | null;
  approvedPacks(): Promise<ApprovedPacks>;
  approve(fingerprint: string): Promise<PackApproveResult>;
  isApproved(fingerprint: string): boolean;
  dismissRequest(packName: string): void;
  reopenRequest(packName: string): void;
  isRequestDismissed(packName: string): boolean;
  panelPackDir(packName: string): string | null;
  packInUse(packName: string): PackOnDisk | null;
  approvedPack(packName: string): PackOnDisk | null;
  packsInUse(): PackOnDisk[];
  packDirInUse(packName: string): string | null;
  setLauncherLookups(lookups: LauncherLookups): void;
  setProviderStatuses(statusesOf: (urls: readonly string[]) => ProviderStatus[]): void;
  setAttentionLookup(isAttentionRaised: (packName: string) => boolean): void;
  setSourceRows(sourceRows: () => readonly PackSourceRow[]): void;
  statusUrlsInUse(): string[];
  launcherProjectsInUse(): string[];
  launcherInUse(packName: string, launcherId: string): ReturnType<typeof approvedLauncher>;
  panelInUse(packName: string, panelId: string): ReturnType<typeof approvedPanel>;
  scheduledEntriesInUse(): ScheduledPackEntry[];
  agentContributionsInUse(): ReturnType<typeof packAgentContributions>;
  agentClisInUse(): ReturnType<typeof packAgentClis>;
  mcpServersForSession(agentId: string, cwd: string): Promise<PackMcpServer[]>;
  sharedMcpServers(agentId: string): PackMcpServer[];
  freshOperatorMcpServerNames(): Promise<OperatorMcpServerNames>;
};

export function createPackStore({ homeDir, statePath, env, log, reloadDebounceMs = PACK_RELOAD_DEBOUNCE_MS }: {
  homeDir: string;
  statePath: string | null;
  env: NodeJS.ProcessEnv;
  log: PackStoreLogger;
  reloadDebounceMs?: number;
}): PackStore {
  const emitter = new EventEmitter();
  let approvedFingerprints = new Set<string>();
  let approvalsLoadError: string | null = null;
  let approvalWrites: Promise<unknown> = Promise.resolve();
  let scanQueue: Promise<void> = Promise.resolve();
  const dismissedFingerprintByPackName = new Map<string, string>();
  const packsDir = path.join(homeDir, PACKS_DIR_NAME);
  const readsByDir = new Map<string, PackRead>();
  const reloadTimersByDir = new Map<string, NodeJS.Timeout>();
  const listedWatchersByDir = new Map<string, StopWatching>();
  let homePackDirs: string[] = [];
  let installedFingerprintsByName: Readonly<Record<string, string>> | null = null;
  let stopLedgerWatch: StopWatching = () => {};
  let homeWarning: string | null = null;
  let stopHomeWatch: StopWatching = () => {};
  let isStopped = false;
  let announcing: 'on' | 'held-until-loaded' = 'on';
  let launcherLookups: LauncherLookups = { resolve: () => ({ ok: false, reason: 'projects are still being matched' }), lastRunOf: () => null };
  let isAttentionRaisedOf = (_packName: string): boolean => false;
  let providerStatusesOf = (_urls: readonly string[]): ProviderStatus[] => [];
  let sourceRowsOf = (): readonly PackSourceRow[] => [];
  let operatorMcpServerNames: OperatorMcpServerNames = NO_OPERATOR_MCP_SERVER_NAMES;

  function announceChange(): void {
    if (isStopped || announcing === 'held-until-loaded') return;
    emitter.emit('changed');
  }

  async function freshOperatorMcpServerNames(): Promise<OperatorMcpServerNames> {
    operatorMcpServerNames = await readOperatorMcpServerNames(env);
    return operatorMcpServerNames;
  }

  function warnUnwatchable(target: string, reason: string): void {
    log.warn(`[packs] could not watch ${target}: ${reason}`);
  }

  function serializeScan(scan: () => Promise<void>): Promise<void> {
    const run = scanQueue.then(scan);
    scanQueue = run.catch(() => undefined);
    return run;
  }

  async function rereadPackNow(packDir: string): Promise<void> {
    const isListed = listedWatchersByDir.has(packDir);
    const isUnderHome = path.dirname(packDir) === packsDir;
    const hasManifest = await fs.promises.access(path.join(packDir, PACK_FILE_NAME)).then(() => true, () => false);
    if (isStopped) return;
    if (isUnderHome) homePackDirs = hasManifest ? [...new Set([...homePackDirs, packDir])].sort() : homePackDirs.filter((dir) => dir !== packDir);
    if (!hasManifest && !isListed) {
      readsByDir.delete(packDir);
      announceChange();
      emitter.emit('removed');
      return;
    }
    const read = await readPackDir(packDir, env);
    installedFingerprintsByName = await readInstalledFingerprints(homeDir);
    readsByDir.set(packDir, read);
    await freshOperatorMcpServerNames();
    announceChange();
  }

  function rereadPack(packDir: string): Promise<void> {
    return serializeScan(() => rereadPackNow(packDir));
  }

  function scheduleReread(packDir: string): void {
    const pending = reloadTimersByDir.get(packDir);
    if (pending) clearTimeout(pending);
    reloadTimersByDir.set(packDir, setTimeout(() => {
      reloadTimersByDir.delete(packDir);
      void rereadPack(packDir);
    }, reloadDebounceMs));
  }

  async function refreshNow(): Promise<void> {
    const found = await packDirsUnder(homeDir);
    const knownDirs = [...new Set([...found.packDirs, ...listedWatchersByDir.keys()])];
    const [freshReads] = await Promise.all([
      Promise.all(knownDirs.map(async (packDir) => [packDir, await readPackDir(packDir, env)] as const)),
      freshOperatorMcpServerNames(),
    ]);
    installedFingerprintsByName = await readInstalledFingerprints(homeDir);
    if (isStopped) return;
    const hasDroppedPack = [...readsByDir.keys()].some((packDir) => !knownDirs.includes(packDir));
    homeWarning = found.warning;
    homePackDirs = found.packDirs;
    readsByDir.clear();
    for (const [packDir, read] of freshReads) readsByDir.set(packDir, read);
    if (hasDroppedPack) emitter.emit('removed');
  }

  function refresh(): Promise<void> {
    return serializeScan(refreshNow);
  }

  async function rescanHomePacks(): Promise<void> {
    await refresh();
    announceChange();
  }

  function watchHomePacks(): void {
    if (isStopped) return;
    stopHomeWatch();
    stopHomeWatch = watchTree(packsDir, () => { void rescanHomePacks(); }, { debounceMs: reloadDebounceMs, onUnwatchable: warnUnwatchable });
  }

  function setListedPaths(listedPaths: readonly string[]): void {
    const wantedDirs = new Set(listedPaths.map((listedPath) => path.resolve(homeDir, listedPath)));
    for (const [packDir, stopListedWatch] of listedWatchersByDir) {
      if (wantedDirs.has(packDir)) continue;
      stopListedWatch();
      listedWatchersByDir.delete(packDir);
      if (!homePackDirs.includes(packDir)) readsByDir.delete(packDir);
      announceChange();
    }
    for (const packDir of wantedDirs) {
      if (listedWatchersByDir.has(packDir) || isStopped) continue;
      listedWatchersByDir.set(packDir, watchTree(packDir, () => scheduleReread(packDir), { onUnwatchable: warnUnwatchable }));
      void rereadPack(packDir);
    }
  }

  function currentReads(): { packDir: string; read: PackRead }[] {
    const takenNames = new Set<string>();
    const takenServerNames = new Set<string>();
    return [...new Set([...homePackDirs, ...listedWatchersByDir.keys()])].flatMap((packDir): { packDir: string; read: PackRead }[] => {
      const read = readsByDir.get(packDir);
      if (!read) return [];
      if (!read.ok) return [{ packDir, read }];
      const name = read.pack.header.name;
      if (takenNames.has(name)) return [{ packDir, read: { ok: false, errors: [`another pack is already named '${name}'`] } }];
      takenNames.add(name);
      const takenServer = packMcpServers(read.pack).find((server) => takenServerNames.has(server.name));
      if (takenServer) return [{ packDir, read: { ok: false, errors: [`another pack already adds an MCP server named '${takenServer.name}'`] } }];
      for (const server of packMcpServers(read.pack)) takenServerNames.add(server.name);
      return [{ packDir, read }];
    });
  }

  function isPlacedByHand(packDir: string, read: PackRead): boolean {
    if (path.dirname(packDir) !== packsDir || installedFingerprintsByName === null) return false;
    const recordedFingerprint = installedFingerprintsByName[path.basename(packDir)];
    if (!read.ok) return recordedFingerprint === undefined;
    return recordedFingerprint !== read.pack.fingerprint;
  }

  function rows(): PackRow[] {
    return currentReads().map(({ packDir, read }) => packRow(packDir, read, approvedFingerprints, isPlacedByHand(packDir, read), operatorMcpServerNames));
  }

  function approvedEntries(): { packDir: string; pack: PackOnDisk }[] {
    return currentReads().flatMap(({ packDir, read }) => (read.ok && approvedFingerprints.has(read.pack.fingerprint) ? [{ packDir, pack: read.pack }] : []));
  }

  function packEntriesInUse(): { packDir: string; pack: PackOnDisk }[] {
    return approvedEntries().filter(({ pack }) => pack.missingRequires.length === 0);
  }

  function packsInUse(): PackOnDisk[] {
    return packEntriesInUse().map(({ pack }) => pack);
  }

  function statusFrame(): PacksStatus {
    const inUse = packsInUse();
    return {
      type: 'packs-status', packs: rows(), sources: [...sourceRowsOf()], themes: approvedPackThemes(inUse), panels: approvedPackPanels(inUse, (packName) => isAttentionRaisedOf(packName)),
      launchers: buttonLaunchers(inUse, launcherLookups.resolve), automations: automaticLaunchers(inUse, launcherLookups.resolve, launcherLookups.lastRunOf), providers: providerStatusesOf(statusUrlsOf(inUse)), warnings: [...(homeWarning === null ? [] : [homeWarning]), ...unmatchedScheduleWarnings(inUse, launcherLookups.resolve), ...agentCliClashWarnings(inUse, isBuiltInAgentId)],
    };
  }

  function servableFile(packName: string, fingerprint: string, filePath: string): Buffer | null {
    const pack = currentReads().flatMap(({ read }) => (read.ok ? [read.pack] : [])).find((candidate) => candidate.header.name === packName && candidate.fingerprint === fingerprint);
    if (pack === undefined) return null;
    if (packsInUse().includes(pack)) return servedPackFile(filePath, pack.filesByPath);
    const preview = packPreviewOf(pack);
    return preview?.filePath === filePath ? preview.bytes : null;
  }

  async function approvedPacks(): Promise<ApprovedPacks> {
    await refresh();
    const packs: PackOnDisk[] = [];
    const warnings = homeWarning === null ? [] : [homeWarning];
    for (const { packDir, read } of currentReads()) {
      if (!read.ok) {
        warnings.push(`The pack at ${packDir} was skipped: ${read.errors[0] ?? 'unreadable'}`);
        continue;
      }
      if (approvedFingerprints.has(read.pack.fingerprint)) {
        packs.push(read.pack);
        continue;
      }
      warnings.push(pendingPackNote(packRow(packDir, read, approvedFingerprints, false, operatorMcpServerNames)));
    }
    return { packs, warnings };
  }

  async function loadApprovals(): Promise<void> {
    if (!statePath) return;
    const outcome = await loadJsonStateFile({ filePath: statePath, parse: (raw) => PacksState.safeParse(raw).data ?? null });
    if (outcome.status === 'unreadable' || outcome.status === 'corrupt') {
      approvalsLoadError = `${statePath} could not be read: ${errorMessage(outcome.error)}`;
      log.warn(`[packs] ${approvalsLoadError}`);
      return;
    }
    if (outcome.status === 'quarantined') log.warn(`[packs] ${statePath} was unreadable and moved to ${outcome.movedTo}`);
    approvalsLoadError = null;
    approvedFingerprints = new Set(outcome.status === 'loaded' ? outcome.value.approvedFingerprints : []);
  }

  async function persistApproval(fingerprint: string): Promise<PackApproveResult> {
    if (!statePath) return { ok: false, error: 'Pack approvals have nowhere to be saved.' };
    if (approvalsLoadError) return { ok: false, error: `Approvals were not saved because ${approvalsLoadError}` };
    const persisted: PacksState = { approvedFingerprints: [...new Set([...approvedFingerprints, fingerprint])] };
    try {
      await writeTextAtomic(statePath, `${JSON.stringify(persisted, null, 2)}\n`, { mkdir: true });
    } catch (error) {
      return { ok: false, error: `Could not save the approval to ${statePath}: ${errorMessage(error)}` };
    }
    approvedFingerprints = new Set(persisted.approvedFingerprints);
    return { ok: true };
  }

  async function approveNow(fingerprint: string): Promise<PackApproveResult> {
    await refresh();
    const pendingRow = rows().find((row) => row.state === 'pending' && row.fingerprint === fingerprint);
    if (!pendingRow) return { ok: false, error: 'That pack changed or is already approved; check the list again.' };
    if (pendingRow.errors.length > 0) return { ok: false, error: `${pendingRow.name} has errors; fix them before approving, so nothing it declares is approved unseen.` };
    const saved = await persistApproval(fingerprint);
    if (saved.ok) announceChange();
    return saved;
  }

  function approve(fingerprint: string): Promise<PackApproveResult> {
    const approval = approvalWrites.then(() => approveNow(fingerprint));
    approvalWrites = approval.catch(() => undefined);
    return approval;
  }

  function watchInstallLedger(): void {
    if (isStopped) return;
    stopLedgerWatch = watchPath(path.join(homeDir, PACKS_INSTALLED_FILE_NAME), () => {
      if (!isStopped) void rescanHomePacks();
    }, { debounceMs: reloadDebounceMs, onUnwatchable: warnUnwatchable });
  }

  async function loadAtBoot(readListedPaths: ListedPathsReader): Promise<void> {
    announcing = 'held-until-loaded';
    try {
      await loadApprovals();
      setListedPaths(await readListedPaths());
      await refresh();
    } finally {
      announcing = 'on';
    }
  }

  async function start(readListedPaths: ListedPathsReader = async () => []): Promise<void> {
    watchHomePacks();
    watchInstallLedger();
    await loadAtBoot(readListedPaths);
    announceChange();
  }

  function stop(): void {
    isStopped = true;
    stopHomeWatch();
    stopLedgerWatch();
    for (const stopListedWatch of listedWatchersByDir.values()) stopListedWatch();
    for (const timer of reloadTimersByDir.values()) clearTimeout(timer);
    listedWatchersByDir.clear();
    reloadTimersByDir.clear();
    emitter.removeAllListeners();
  }

  function pendingFingerprintOf(packName: string): string | null {
    return rows().find((row) => row.name === packName && row.state === 'pending')?.fingerprint ?? null;
  }

  function dismissRequest(packName: string): void {
    const fingerprint = pendingFingerprintOf(packName);
    if (fingerprint !== null) dismissedFingerprintByPackName.set(packName, fingerprint);
  }

  function isRequestDismissed(packName: string): boolean {
    const dismissedFingerprint = dismissedFingerprintByPackName.get(packName);
    return dismissedFingerprint !== undefined && dismissedFingerprint === pendingFingerprintOf(packName);
  }

  function panelPackDir(packName: string): string | null {
    const entry = packEntriesInUse().find(({ pack }) => pack.header.name === packName && pack.ui?.ok === true && pack.ui.value.panels.length > 0);
    return entry?.packDir ?? null;
  }

  function sharedMcpServers(agentId: string): PackMcpServer[] {
    return packMcpServersForAgent(agentId, packsInUse(), operatorMcpServerNames);
  }

  async function mcpServersForSession(agentId: string, cwd: string): Promise<PackMcpServer[]> {
    const packs = packsInUse();
    if (packs.every((pack) => packMcpServers(pack).length === 0)) return [];
    const codexNames = agentId === 'codex' ? await readCodexOperatorServerNames(env, cwd) : operatorMcpServerNames.codex;
    if (codexNames === null) return [];
    return packMcpServersForAgent(agentId, packs, { ...operatorMcpServerNames, codex: codexNames });
  }

  return Object.assign(emitter, {
    start, loadAtBoot, stop, freshOperatorMcpServerNames, rescanHomePacks, setListedPaths, statusFrame, servableFile, approvedPacks, approve, panelPackDir, packsInUse, packInUse: (packName: string) => packsInUse().find((pack) => pack.header.name === packName) ?? null, approvedPack: (packName: string) => approvedEntries().find(({ pack }) => pack.header.name === packName)?.pack ?? null, packDirInUse: (packName: string) => packEntriesInUse().find(({ pack }) => pack.header.name === packName)?.packDir ?? null, isApproved: (fingerprint: string) => approvedFingerprints.has(fingerprint),
    dismissRequest, reopenRequest: (packName: string) => { dismissedFingerprintByPackName.delete(packName); }, isRequestDismissed,
    setLauncherLookups: (lookups: LauncherLookups) => { launcherLookups = lookups; },
    setProviderStatuses: (statusesOf: (urls: readonly string[]) => ProviderStatus[]) => { providerStatusesOf = statusesOf; },
    setAttentionLookup: (isAttentionRaised: (packName: string) => boolean) => { isAttentionRaisedOf = isAttentionRaised; },
    setSourceRows: (sourceRows: () => readonly PackSourceRow[]) => { sourceRowsOf = sourceRows; },
    statusUrlsInUse: () => statusUrlsOf(packsInUse()),
    launcherProjectsInUse: () => launcherProjects(packsInUse()),
    launcherInUse: (packName: string, launcherId: string) => approvedLauncher(packsInUse(), packName, launcherId),
    panelInUse: (packName: string, panelId: string) => approvedPanel(packsInUse(), packName, panelId),
    scheduledEntriesInUse: () => scheduledEntries(packsInUse()),
    agentContributionsInUse: () => packAgentContributions(packsInUse()),
    agentClisInUse: () => packAgentClis(packsInUse()),
    mcpServersForSession,
    sharedMcpServers,
  });
}
