import fs from "node:fs";

import type { ResolvedHookTool } from '../core/hook-tools.ts';
import type { InputReadyCondition } from '../core/input-ready-core.ts';
import type { InstalledHookFlags, InstalledHooks, UserHook } from '../core/user-hooks-core.ts';
import type { SessionAgentHomeChoice } from "../agent-home.ts";
import claudeCode from "./claude-code.ts";
import codex from "./codex.ts";
import type { ResolvedCodexShellPolicy } from "./codex.ts";
import gemini from "./gemini.ts";
import qwen from "./qwen.ts";
import copilot from "./copilot.ts";
import grok from "./grok.ts";
import kimi from "./kimi.ts";
import opencode from "./opencode.ts";
import pi from "./pi.ts";
import antigravity from "./antigravity.ts";
import shell from "./shell.ts";
import { createCustomAdapter } from "./custom.ts";

import type { HookProfile } from "../../detection/hook-source.ts";
import type { PackMcpServer } from "../../shared/contracts/pack.ts";
import type { TitleProfile } from "../../detection/osc-title-source.ts";
import { execFileAsync } from "../../server/child-process-safe.ts";
import { PATH_PROBE_OPTIONS, pathProbeKey, pathProbesFor } from "../core/spawn-command.ts";
import type { PathLookupExecFile, PathProbe, ResolvedCommand } from "../core/spawn-command.ts";
import type { AgentEnvOptions, AgentEnvProfile, SpawnEnv } from "../core/spawn-env.ts";
import type { TaskTitleVocabulary } from "../core/task-title-core.ts";
import type { AgentHomeProfile } from "../core/agent-home-core.ts";
import type { HookPayload } from "../../shared/contracts/index.ts";
import type { AgentCliDeclaration } from "../../shared/contracts/agent-cli.ts";
import type { PromptContextReply } from "../../shared/contracts/refocus.ts";
import type { ModelSelection } from "../../shared/contracts/agent-models.ts";

interface AgentCapabilities {
  hooks: boolean;
  awaitingInput: boolean;
  backgroundAgents: boolean;
  resume: boolean;
  planLimits: boolean;
  saneYolo: boolean;
  compactQuiet: boolean;
  headless: boolean;
  subagentTurnStops?: boolean;
  announcesFinishedBackgroundWork?: boolean;
  ptyInitialPrompt?: boolean;
  toolHookContext?: boolean;
  resumeNoteByHook?: boolean;
}


interface ProjectConfigCandidate {
  relPath: string;
  presenceIsHit?: boolean;
}

interface SettingsFileInjection {
  kind: "settings-file";
}

interface HookedAgentHome {
  homeEnvName: string;
  readTrust(sessionFolder: string): Promise<void>;
  prepareHome(env: Record<string, string | undefined>, sessionFolder: string, homeChoice: SessionAgentHomeChoice, packSkillDirs?: readonly string[]): { home: string; isTrusted: boolean; mayRebindPromptKeys: boolean } | { refusal: string };
  releaseHome(home: string, sessionFolder: string): void;
}

interface ArgvConfigInjection {
  kind: "argv-config";
  relayLaunch: readonly string[];
  events: string[];
  buildHookArgs(options?: {
    relayLaunch?: readonly string[];
    events?: string[];
    bypassHookTrust?: boolean;
    hookTools?: ResolvedHookTool[];
    userHooks?: readonly UserHook[];
    observeToolCalls?: boolean;
    hasHomeHooks?: boolean;
  }): string[] | null;
  projectConfigCandidates: readonly ProjectConfigCandidate[];
  userConfigFolders(env: Record<string, string | undefined>): string[];
  mayContributeHooks(configText: unknown): boolean;
  mayRebindPromptKeys?(configText: string): boolean;
  home?: HookedAgentHome;
}

interface HomeHooksFileInjection {
  kind: "home-hooks-file";
  setupCommand: string;
  filePath(env?: Record<string, string | undefined>, homedir?: string): string;
  classifyContents(contents: string): string;
  isSaneYoloReady(contents: string): boolean;
  projectConfigCandidates: readonly ProjectConfigCandidate[];
  userConfigFolders(env: Record<string, string | undefined>): string[];
  mayContributeHooks(configText: unknown): boolean;
}

interface ScratchAgentHome {
  home: string;
  configSuffix: string;
  files: Readonly<Record<string, string>>;
}

interface GeneratedHomeLaunch {
  listenerPort: number;
  folderTrustRoot: string;
  sessionFolder: string;
  isCleanHome: boolean;
  accountFolder?: string | null;
  packSkillDirs?: readonly string[];
  hasPackHooks?: boolean;
  modelSelection?: ModelSelection | null;
  isSandboxed?: boolean;
  packServers?: readonly PackMcpServer[];
  sharedPackServers?: readonly PackMcpServer[];
}

interface GeneratedHomeInjection {
  kind: "generated-home";
  homeEnvName: string;
  prepareHome(env: Record<string, string | undefined>, launch: GeneratedHomeLaunch): { home: string; homeEnvValue?: string; args?: string[]; env?: Record<string, string> } | { refusal: string };
  prepareScratchHome(env: Record<string, string | undefined>, scratch: ScratchAgentHome): { home: string; homeEnvValue?: string; args?: string[]; env?: Record<string, string> } | { refusal: string };
  releaseHome(home: string): void;
  projectConfigCandidates: readonly ProjectConfigCandidate[];
  userConfigFolders(env: Record<string, string | undefined>): string[];
  mayTurnHooksOff(configText: unknown): boolean;
}

type HookInjection = SettingsFileInjection | ArgvConfigInjection | HomeHooksFileInjection | GeneratedHomeInjection;

interface TerminalPromptKeys {
  permissionSubjectByToolName: Readonly<Record<string, string>>;
  approve: readonly string[];
  deny: readonly string[];
  questionToolName: string;
  doesAgentWorkWhileAsking: boolean;
  openOptions: readonly string[];
  close: readonly string[];
}

interface AgentHookProfile extends HookProfile {
  injection: HookInjection;
  describeInstalledHooks?(flags: InstalledHookFlags): InstalledHooks;
  enrichPayload?(event: string, payload: HookPayload, agentEnv: Record<string, string | undefined>): Promise<HookPayload>;
  createPayloadEnricher?(): (event: string, payload: HookPayload) => HookPayload;
  questionToolName?: string;
  questionHoldCapSeconds?: number;
  terminalPromptKeys?: TerminalPromptKeys;
}

interface AgentTitleProfile extends TitleProfile {
  quietUntilFirstPrompt?: boolean;
  taskTitle: TaskTitleVocabulary;
  projectTitleOf?(cwdBasename: string): string;
}

interface AgentArgsOptions {
  dangerouslySkipPermissions?: boolean;
  resumeSessionId?: string | null;
  cwd?: string | null;
  shellPath?: string | null;
  prependPathDirs?: readonly string[];
  shellEnv?: Readonly<Record<string, string | undefined>> | null;
  injectedEnvKeys?: readonly string[];
  platform?: NodeJS.Platform;
  extraArgs?: string[];
  initialPrompt?: string | null;
  shellPolicyReading?: ResolvedCodexShellPolicy | null;
}

interface AgentSpawnCommandOptions {
  platform: NodeJS.Platform;
  resolved?: ResolvedCommand | null;
  settingsArgs?: string[];
  agentArgs?: string[];
}

interface AgentCommandOptions {
  platform?: NodeJS.Platform;
  execFile?: PathLookupExecFile;
  pathExists?: (candidate: string) => boolean;
}

interface AgentAdapter {
  id: string;
  label: string;
  usageVendor: string;
  commandName: string;
  envProfile: AgentEnvProfile;
  titleProfile: AgentTitleProfile;
  hooks: AgentHookProfile | null;
  capabilities: AgentCapabilities;
  inputReady?: InputReadyCondition;
  promptContextReply?: PromptContextReply;
  emptiesInputOnLineKill?: boolean;
  resolveCommand(options?: AgentCommandOptions): ResolvedCommand;
  buildSpawnCommand(options: AgentSpawnCommandOptions): { file: string; args: string[] };
  buildEnv(baseEnv: SpawnEnv, extraEnv: SpawnEnv | null | undefined, options?: AgentEnvOptions): SpawnEnv;
  buildArgs(options?: AgentArgsOptions): string[];
  osSandboxArgs?(options: { dangerouslySkipPermissions: boolean }): string[];
  settingsArgs?(settingsPath: string): string[];
  trustFolder?(sessionFolder: string, env: SpawnEnv): Promise<void>;
  readShellPolicy?(sessionFolder: string, env: SpawnEnv): Promise<ResolvedCodexShellPolicy | null>;
  sessionIdOf?(payload: HookPayload): unknown;
  accountHomeProfile?: AgentHomeProfile;
  accountHomeEnvName?: string;
  credentialEnvNames?: readonly string[];
  unavailableReason?: string;
}

type AgentAdapterShape = AgentAdapter & Record<string, unknown>;

function canRunUnderAccount(adapter: Pick<AgentAdapter, "accountHomeProfile" | "accountHomeEnvName"> | null | undefined): boolean {
  return Boolean(adapter?.accountHomeProfile || adapter?.accountHomeEnvName);
}

const DEFAULT_AGENT_ID = claudeCode.id;

type AgentTier = "first-class" | "hooked" | "title-only" | "shell";

const GOOSE = createCustomAdapter(
  { id: "goose", label: "Goose", command: "goose", args: ["session"] },
  { initialPromptArgs: (initialPrompt) => ["run", "--interactive", `--text=${initialPrompt}`] },
);
const CURSOR = createCustomAdapter(
  { id: "cursor", label: "Cursor CLI", command: "agent", args: [] },
  { initialPromptArgs: (initialPrompt) => ["--", initialPrompt] },
);

interface BuiltInAgent {
  adapter: AgentAdapter;
  tier: AgentTier;
}

const BUILT_IN_AGENTS: readonly BuiltInAgent[] = Object.freeze([
  { adapter: claudeCode, tier: "first-class" },
  { adapter: codex, tier: "first-class" },
  { adapter: antigravity, tier: "first-class" },
  { adapter: kimi, tier: "hooked" },
  { adapter: opencode, tier: "hooked" },
  { adapter: pi, tier: "hooked" },
  { adapter: gemini, tier: "hooked" },
  { adapter: qwen, tier: "hooked" },
  { adapter: copilot, tier: "hooked" },
  { adapter: grok, tier: "hooked" },
  { adapter: GOOSE, tier: "title-only" },
  { adapter: CURSOR, tier: "title-only" },
  { adapter: shell, tier: "shell" },
]);
const ADAPTERS = new Map(BUILT_IN_AGENTS.map(({ adapter }) => [adapter.id, adapter]));

function isFirstClassAgent(agentId: string): boolean {
  return BUILT_IN_AGENTS.some(({ adapter, tier }) => adapter.id === agentId && tier === "first-class");
}

const customAdapters = new Map<string, AgentAdapter>();
const customAgentFingerprints = new Map<string, string>();

const resolvedCommands = new Map<string, ResolvedCommand>();
const scannedAgentIds = new Set<string>();

function declarationFingerprint(declaration: AgentCliDeclaration): string {
  return JSON.stringify([
    declaration.command,
    declaration.args,
    declaration.idleTitle ?? null,
    declaration.busyTitle ?? null,
  ]);
}

function customAgentFingerprint(agentId: string | null | undefined): string | null {
  if (agentId == null) return null;
  return customAgentFingerprints.get(agentId) ?? null;
}

function isBuiltInAgentId(agentId: string): boolean {
  return ADAPTERS.has(agentId);
}

function setCustomAgents(allDeclared: readonly AgentCliDeclaration[]): string[] {
  const isTakenEarlier = (declaration: AgentCliDeclaration, index: number) => isBuiltInAgentId(declaration.id) || allDeclared.findIndex(({ id }) => id === declaration.id) < index;
  const shadowedIds = allDeclared.filter(isTakenEarlier).map(({ id }) => id);
  const declared = allDeclared.filter((declaration, index) => !isTakenEarlier(declaration, index));
  const nextFingerprintById = new Map<string, string>();
  for (const declaration of declared) nextFingerprintById.set(declaration.id, declarationFingerprint(declaration));
  for (const [customId, previousFingerprint] of customAgentFingerprints) {
    if (nextFingerprintById.get(customId) === previousFingerprint) continue;
    resolvedCommands.delete(customId);
    scannedAgentIds.delete(customId);
  }
  customAdapters.clear();
  customAgentFingerprints.clear();
  for (const declaration of declared) {
    customAdapters.set(declaration.id, createCustomAdapter(declaration));
    customAgentFingerprints.set(declaration.id, nextFingerprintById.get(declaration.id) ?? declarationFingerprint(declaration));
  }
  return shadowedIds;
}

function hookProfileOf(adapter: AgentAdapter): AgentHookProfile | null {
  if (!adapter.capabilities.hooks) return null;
  return adapter.hooks;
}

function projectHookConfigRelPaths(): string[] {
  const relPaths = new Set<string>();
  for (const { adapter } of BUILT_IN_AGENTS) {
    const injection = hookProfileOf(adapter)?.injection;
    if (!injection || !("projectConfigCandidates" in injection)) continue;
    for (const { relPath } of injection.projectConfigCandidates) relPaths.add(relPath);
  }
  return [...relPaths];
}

function listAgentIds(): string[] {
  return [...ADAPTERS.keys(), ...customAdapters.keys()];
}

function isKnownAgentId(agentId: unknown): boolean {
  if (typeof agentId !== "string") return false;
  return ADAPTERS.has(agentId) || customAdapters.has(agentId);
}

function getAdapter(agentId: string | null | undefined): AgentAdapter | null {
  if (agentId == null) return ADAPTERS.get(DEFAULT_AGENT_ID) ?? null;
  return ADAPTERS.get(agentId) ?? customAdapters.get(agentId) ?? null;
}

function resolveAdapter(
  agentId: string | null | undefined,
  { warn = console.warn, label = "" }: { warn?: (message: string) => void; label?: string } = {},
): AgentAdapter | null {
  const adapter = getAdapter(agentId);
  if (adapter) return adapter;
  warn(`[glimmervoid]${label ? ` ${label}:` : ""} the agent "${agentId}" is not installed`);
  return missingAgentAdapter(String(agentId));
}

function missingAgentAdapter(agentId: string): AgentAdapter {
  return {
    ...createCustomAdapter({ id: agentId, label: agentId, command: agentId, args: [] }),
    resolveCommand: () => ({ path: null, kind: "unresolved" }),
    unavailableReason: `${agentId} is not installed: Glimmervoid runs Claude Code, Codex and Antigravity CLI, and a pack can add any other agent`,
  };
}

function commandFor(adapterOrId: AgentAdapter | string, options?: AgentCommandOptions): ResolvedCommand {
  const adapter = typeof adapterOrId === "string" ? resolveAdapter(adapterOrId) : adapterOrId;
  if (!adapter) throw new TypeError("default agent adapter is unavailable");
  const cached = resolvedCommands.get(adapter.id);
  if (cached?.path) return cached;
  const resolved = adapter.resolveCommand(options);
  resolvedCommands.set(adapter.id, resolved);
  return resolved;
}

function spawnableCommandFor(adapter: AgentAdapter, options?: AgentCommandOptions): ResolvedCommand {
  const cachedPath = resolvedCommands.get(adapter.id)?.path;
  const pathExists = options?.pathExists ?? fs.existsSync;
  if (cachedPath && !pathExists(cachedPath)) resolvedCommands.delete(adapter.id);
  return commandFor(adapter, options);
}

function describeAgentResolvability(agentId: string): { label: string; path: string | null; resolvable: boolean } {
  const adapter = getAdapter(agentId);
  if (!adapter) return { label: agentId, path: null, resolvable: false };
  const resolvedPath = commandFor(adapter)?.path ?? null;
  return { label: adapter.label || agentId, path: resolvedPath, resolvable: !!resolvedPath };
}

function cachedAgentResolvability(agentId: string): { label: string; path: string | null; resolvable: boolean | null } {
  const adapter = getAdapter(agentId);
  if (!adapter) return { label: agentId, path: null, resolvable: false };
  const cached = resolvedCommands.get(adapter.id);
  if (!cached) return { label: adapter.label || agentId, path: null, resolvable: null };
  return { label: adapter.label || agentId, path: cached.path ?? null, resolvable: !!cached.path };
}

function resetCommandCache(): void {
  resolvedCommands.clear();
  scannedAgentIds.clear();
}

const UNRESOLVED_AGENT_RESCAN_AFTER_MS = 30_000;
const MAX_PATH_PROBE_ROUNDS = 3;
const NO_PATH_MATCH_OUTPUT = "";
let inFlightAgentScan: Promise<void> | null = null;
let lastAgentScanEndedAtMs: number | null = null;
const agentScanEndedListeners = new Set<() => void>();

type PathProbeOutcome = { kind: "output"; output: string } | { kind: "transient-failure" };

function isTransientProbeFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return true;
  const { killed, code } = error as { killed?: unknown; code?: unknown };
  if (killed === true) return true;
  return typeof code === "string" && code !== "ENOENT";
}

function runPathProbe(probe: PathProbe): Promise<PathProbeOutcome> {
  return execFileAsync(probe.file, [...probe.args], { encoding: "utf8", timeout: PATH_PROBE_OPTIONS.timeout }).then(
    ({ stdout }): PathProbeOutcome => ({ kind: "output", output: String(stdout) }),
    (error: unknown): PathProbeOutcome => isTransientProbeFailure(error) ? { kind: "transient-failure" } : { kind: "output", output: NO_PATH_MATCH_OUTPUT },
  );
}

async function recordPathProbes(probes: readonly PathProbe[], outcomeByProbeKey: Map<string, PathProbeOutcome>): Promise<void> {
  const unrecordedProbeByKey = new Map<string, PathProbe>();
  for (const probe of probes) {
    const probeKey = pathProbeKey(probe);
    if (!outcomeByProbeKey.has(probeKey)) unrecordedProbeByKey.set(probeKey, probe);
  }
  await Promise.all([...unrecordedProbeByKey].map(async ([probeKey, probe]) => {
    outcomeByProbeKey.set(probeKey, await runPathProbe(probe));
  }));
}

function resolveFromRecordedProbes(
  adapter: AgentAdapter,
  outcomeByProbeKey: ReadonlyMap<string, PathProbeOutcome>,
): { resolved: ResolvedCommand | null; unrecordedProbes: PathProbe[]; hasTransientFailure: boolean } {
  const unrecordedProbes: PathProbe[] = [];
  let hasTransientFailure = false;
  const resolved = adapter.resolveCommand({
    execFile: (file, args) => {
      const outcome = outcomeByProbeKey.get(pathProbeKey({ file, args }));
      if (outcome === undefined) {
        unrecordedProbes.push({ file, args: [...args] });
        throw new Error(`PATH probe ${file} has not run yet`);
      }
      if (outcome.kind === "transient-failure") {
        hasTransientFailure = true;
        throw new Error(`PATH probe ${file} timed out or could not start`);
      }
      return outcome.output;
    },
  });
  if (unrecordedProbes.length > 0 || hasTransientFailure) return { resolved: null, unrecordedProbes, hasTransientFailure };
  return { resolved, unrecordedProbes, hasTransientFailure };
}

async function runAgentScan(): Promise<void> {
  const outcomeByProbeKey = new Map<string, PathProbeOutcome>();
  const scannedAdapters = listAgentIds().map((agentId) => getAdapter(agentId)).filter((adapter) => adapter !== null);
  let unsettledAdapters = scannedAdapters;
  const transientlyFailedAgentIds = new Set<string>();
  let probesToRun = unsettledAdapters.flatMap((adapter) => pathProbesFor(adapter.commandName, process.platform));
  for (let round = 0; round < MAX_PATH_PROBE_ROUNDS && unsettledAdapters.length > 0; round++) {
    await recordPathProbes(probesToRun, outcomeByProbeKey);
    const adaptersWaitingOnProbes: AgentAdapter[] = [];
    probesToRun = [];
    for (const adapter of unsettledAdapters) {
      const { resolved, unrecordedProbes, hasTransientFailure } = resolveFromRecordedProbes(adapter, outcomeByProbeKey);
      if (hasTransientFailure) transientlyFailedAgentIds.add(adapter.id);
      if (unrecordedProbes.length > 0) {
        adaptersWaitingOnProbes.push(adapter);
        probesToRun.push(...unrecordedProbes);
        continue;
      }
      if (resolved && getAdapter(adapter.id) === adapter) resolvedCommands.set(adapter.id, resolved);
    }
    unsettledAdapters = adaptersWaitingOnProbes;
  }
  for (const adapter of scannedAdapters) {
    if (getAdapter(adapter.id) === adapter && !transientlyFailedAgentIds.has(adapter.id)) scannedAgentIds.add(adapter.id);
  }
}

function scanAgentCommands(): Promise<void> {
  if (inFlightAgentScan) return inFlightAgentScan;
  inFlightAgentScan = runAgentScan().finally(() => {
    inFlightAgentScan = null;
    lastAgentScanEndedAtMs = performance.now();
    for (const listener of agentScanEndedListeners) listener();
  });
  return inFlightAgentScan;
}

function rescanAgentCommands(): Promise<void> {
  if (!inFlightAgentScan) return scanAgentCommands();
  return inFlightAgentScan.then(() => scanAgentCommands());
}

function isAgentScanRunning(): boolean {
  return inFlightAgentScan !== null;
}

function hasUnscannedAgent(): boolean {
  return listAgentIds().some((agentId) => !scannedAgentIds.has(agentId) && !resolvedCommands.has(agentId));
}

function isAgentScanDue(): boolean {
  if (hasUnscannedAgent()) return true;
  if (listAgentIds().every((agentId) => resolvedCommands.get(agentId)?.path)) return false;
  return lastAgentScanEndedAtMs === null || performance.now() - lastAgentScanEndedAtMs >= UNRESOLVED_AGENT_RESCAN_AFTER_MS;
}

function onAgentScanEnded(listener: () => void): void {
  agentScanEndedListeners.add(listener);
}

export {
  BUILT_IN_AGENTS,
  canRunUnderAccount,
  DEFAULT_AGENT_ID,
  listAgentIds,
  isKnownAgentId,
  getAdapter,
  hookProfileOf,
  projectHookConfigRelPaths,
  resolveAdapter,
  cachedAgentResolvability,
  commandFor,
  customAgentFingerprint,
  describeAgentResolvability,
  isAgentScanDue,
  isAgentScanRunning,
  hasUnscannedAgent,
  onAgentScanEnded,
  resetCommandCache,
  rescanAgentCommands,
  scanAgentCommands,
  setCustomAgents,
  spawnableCommandFor,
  isFirstClassAgent,
};
export type { TerminalPromptKeys, AgentAdapter, AgentAdapterShape, AgentArgsOptions, AgentCapabilities, AgentCommandOptions, AgentHookProfile, AgentSpawnCommandOptions, AgentTitleProfile, ArgvConfigInjection, GeneratedHomeInjection, GeneratedHomeLaunch, HomeHooksFileInjection, HookedAgentHome, ProjectConfigCandidate, ScratchAgentHome };
