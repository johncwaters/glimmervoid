import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { HookRouter } from '../../detection/hook-source.ts';
import type { ResolvedHookTool } from '../../session/core/hook-tools.ts';
import { appendUserHooks } from '../../session/core/user-hooks-core.ts';
import type { UserHook } from '../../session/core/user-hooks-core.ts';
import { DEFAULT_AGENT_ID } from '../../session/adapters/index.ts';
import type { ScratchAgentHome } from '../../session/adapters/index.ts';
import { Session } from '../../session/sessions.ts';
import type { SessionOptions } from '../../session/sessions.ts';
import type { SessionAccountHome } from '../../session/core/agent-account-core.ts';
import { buildLanePermissions, CLOSED_LANE_ACCESS_CONFIG, LANE_CONFIG_EDIT_DENY_RULES, laneAccess, withAllowRules, withLaneAccessRules } from './core/lane-permissions-core.ts';
import type { LaneAccessConfig } from './core/lane-permissions-core.ts';
import { prepareLaneMcp } from './lane-mcp.ts';
import { awaitSessionExit, registerEphemeralSession } from './ephemeral-session.ts';
import { resolveRequiredSaneYoloHookTools } from '../hook-tools.ts';
import { makeHostScratchDirectory } from '../host-scratch.ts';
import { writeJsonAtomic } from '../json-file.ts';
import { choiceSelection, selectionArgs } from '../../shared/agent-models-core.ts';
import type { RecordLane, SpawnGate } from './ephemeral-session.ts';

const SETTINGS_DIR_PREFIX = 'glimmervoid-lane-settings-';
const GH_CONFIG_DIR_PREFIX = 'glimmervoid-lane-gh-';
const KIMI_AGENT_ID = 'kimi';
const CODEX_AGENT_ID = 'codex';
const CODEX_LANE_PERMISSION_PROFILE = 'glimmervoid_lane';
const CODEX_PROMPT_FILENAME = 'lane-prompt.md';
const CODEX_PROMPT_BOOTSTRAP = `Read ${CODEX_PROMPT_FILENAME} in the current folder and follow its instructions.`;
const GUARD_HOOK_UNAVAILABLE_ERROR = 'Sane YOLO is unavailable';

const LANE_SPAWN_DENY_TOOLS = Object.freeze(['Edit', 'NotebookEdit', 'Task', 'Bash(git push:*)']);
const RESEARCH_LANE_DENY_RULES = Object.freeze([
  'Bash(git push:*)',
  'Bash(*--output*)',
  'Edit',
  'NotebookEdit',
  ...LANE_CONFIG_EDIT_DENY_RULES,
]);
const UNSCOPED_SHELL_TOOL = 'Bash';
const PUSH_DISABLED_URL = 'https://push-disabled.invalid/';

interface LaneWorkDir {
  dir: string;
  cleanup(): Promise<void>;
}

function hooksPathPinnedSpawnEnv(): Record<string, string> {
  return {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'remote.origin.pushurl',
    GIT_CONFIG_VALUE_1: PUSH_DISABLED_URL,
    GIT_CONFIG_KEY_2: 'core.hooksPath',
    GIT_CONFIG_VALUE_2: '',
    GLIMMERVOID_POSTHOG_API_KEY: '',
    GLIMMERVOID_TELEGRAM_BOT_TOKEN: '',
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0',
  };
}

async function makeLaneWorkDir(root: string, prefix: string): Promise<LaneWorkDir> {
  const safePrefix = `glimmervoid-wt-lane-${prefix}`.replace(/[^\w.-]+/g, '-');
  await fsPromises.mkdir(root, { recursive: true });
  const dir = await fsPromises.mkdtemp(path.join(root, `${safePrefix}-`));
  return {
    dir,
    cleanup: () => fsPromises.rm(dir, { recursive: true, force: true }).catch(() => {}),
  };
}

type LaneSpawn = (options: {
  id: string;
  name: string;
  prompt: string;
  cwd: string;
  repository?: string | null;
  agent?: string;
  extraArgs?: string[];
  model?: string | null;
  effort?: string | null;
  signal?: AbortSignal | null;
  spawnEnv?: Readonly<Record<string, string>>;
  settingsPermissions?: { deny: string[]; defaultMode: string; allow?: string[] };
  omitDefaultPostureArgs?: boolean;
}) => Promise<void>;

interface LaneSpawnOptions {
  sessions?: Map<string, unknown>;
  closeSessionDataClients?: (id: string) => void;
  hookRouter?: Pick<HookRouter, 'register' | 'unregister'> | null;
  getHookPort?: (() => number | null) | null;
  spawnGate?: SpawnGate | null;
  replayBufferKB?: number;
  recordLane?: RecordLane | null;
  laneName: string;
  getSaneYoloUnreadablePaths: () => readonly string[];
  allowTools?: readonly string[];
  settingsPermissions?: Record<string, unknown>;
  spawnEnv?: Readonly<Record<string, string>> | null;
  getLaneAccessConfig?: (repositoryFullName: string | null) => LaneAccessConfig;
  createSession?: (options: SessionOptions) => Session;
  prepareMcp?: typeof prepareLaneMcp;
  accountHomeFor?: ((agentId: string) => SessionAccountHome) | null;
}

async function writeStandaloneDenySettings(permissions: unknown, userHooks: readonly UserHook[]): Promise<{ args: string[]; cleanup(): Promise<void> }> {
  const settingsDirectory = await makeHostScratchDirectory(SETTINGS_DIR_PREFIX);
  const settingsPath = path.join(settingsDirectory, 'settings.json');
  const removeSettingsDirectory = () => fsPromises.rm(settingsDirectory, { recursive: true, force: true }).catch(() => {});
  try {
    await writeJsonAtomic(settingsPath, userHooks.length > 0 ? { permissions, hooks: appendUserHooks({}, userHooks) } : { permissions });
  } catch (error) {
    await removeSettingsDirectory();
    throw error;
  }
  return { args: ['--settings', settingsPath], cleanup: removeSettingsDirectory };
}

async function makeEmptyLaneAgentHome(): Promise<{ scratchAgentHome: ScratchAgentHome; cleanup(): Promise<void> }> {
  const homeParent = await makeHostScratchDirectory(SETTINGS_DIR_PREFIX);
  return {
    scratchAgentHome: { home: path.join(homeParent, 'home'), configSuffix: '', files: {} },
    cleanup: () => fsPromises.rm(homeParent, { recursive: true, force: true }).catch(() => {}),
  };
}

async function makeLaneGhConfigDirectory(): Promise<{ path: string; remove(): Promise<void> }> {
  const ghConfigDirectory = await makeHostScratchDirectory(GH_CONFIG_DIR_PREFIX);
  return { path: ghConfigDirectory, remove: () => fsPromises.rm(ghConfigDirectory, { recursive: true, force: true }).catch(() => {}) };
}

function headlessPromptLaunch(agent: string, prompt: string): { args: string[]; initialPrompt: string | null } {
  if (agent === KIMI_AGENT_ID) return { args: ['-p', prompt], initialPrompt: null };
  if (agent === CODEX_AGENT_ID) return { args: [CODEX_PROMPT_BOOTSTRAP], initialPrompt: null };
  return { args: [], initialPrompt: prompt };
}

function codexLaneExecArgs(laneDir: string, homeDir: string): string[] {
  const filesystem = [[':root', 'read'], [homeDir, 'none'], [laneDir, 'write']].map(([folder, access]) => `${JSON.stringify(folder)}=${JSON.stringify(access)}`).join(',');
  return [
    'exec', '--skip-git-repo-check',
    '-c', `default_permissions="${CODEX_LANE_PERMISSION_PROFILE}"`,
    '-c', `permissions.${CODEX_LANE_PERMISSION_PROFILE}.filesystem={${filesystem}}`,
  ];
}

function laneAgentArgs({ agent, isClaude, isCodex, extraArgs, model, effort, postureArgs, standaloneArgs, laneDir }: {
  agent: string; isClaude: boolean; isCodex: boolean; extraArgs: readonly string[]; model: string | null; effort: string | null; postureArgs: readonly string[]; standaloneArgs: readonly string[]; laneDir: string;
}): string[] {
  const modelArgs = selectionArgs(choiceSelection(isClaude ? DEFAULT_AGENT_ID : agent, { model, effort }));
  if (isClaude) {
    const printFlag = extraArgs[0] === '-p' ? [] : ['-p'];
    return [...printFlag, ...postureArgs, ...extraArgs, ...standaloneArgs, ...modelArgs];
  }
  if (isCodex) return [...codexLaneExecArgs(laneDir, os.homedir()), ...extraArgs, ...modelArgs];
  return [...extraArgs, ...modelArgs];
}

function createLaneSpawn({
  sessions = new Map(), closeSessionDataClients = () => {}, hookRouter = null, getHookPort = null,
  spawnGate = null, replayBufferKB = undefined, recordLane = null, laneName, getSaneYoloUnreadablePaths, allowTools = [],
  createSession = (options) => new Session(options), settingsPermissions, spawnEnv = null,
  prepareMcp = prepareLaneMcp, getLaneAccessConfig = () => CLOSED_LANE_ACCESS_CONFIG, accountHomeFor = null,
}: LaneSpawnOptions): LaneSpawn {
  return async function spawnLaneSession({
    id, name, prompt, cwd, repository = null, agent = DEFAULT_AGENT_ID, extraArgs = [], model = null, effort = null, signal = null,
    spawnEnv: callSpawnEnv, settingsPermissions: callPermissions, omitDefaultPostureArgs = false,
  }) {
    const isCodex = agent === CODEX_AGENT_ID;
    const isKimi = agent === KIMI_AGENT_ID;
    const isClaude = !isCodex && !isKimi;
    const guardHookTools = hookRouter ? resolveRequiredSaneYoloHookTools(getSaneYoloUnreadablePaths()) : [];
    if (guardHookTools === null) throw new Error(GUARD_HOOK_UNAVAILABLE_ERROR);
    const laneGhConfig = await makeLaneGhConfigDirectory();
    try {
      await runLaneSession(guardHookTools, laneGhConfig.path);
    } finally {
      await laneGhConfig.remove();
    }

    async function runLaneSession(saneYoloHookTools: readonly ResolvedHookTool[], laneGhConfigDir: string): Promise<void> {
      const mergedSpawnEnv = { ...spawnEnv, ...callSpawnEnv };
      const effectivePermissions = callPermissions ?? settingsPermissions;
      const skipPermissions = effectivePermissions?.defaultMode === 'bypassPermissions';
      const grantsUnscopedShell = skipPermissions || extraArgs.includes(UNSCOPED_SHELL_TOOL)
        || (Array.isArray(effectivePermissions?.allow) && effectivePermissions.allow.includes(UNSCOPED_SHELL_TOOL));
      const { readToken, extraFetchDomains } = getLaneAccessConfig(repository);
      const access = laneAccess({
        agent, readToken: grantsUnscopedShell ? null : readToken, extraFetchDomains, ghConfigDir: laneGhConfigDir,
        inheritedEnv: { ...process.env, ...mergedSpawnEnv },
      });
      const denyTools = [...LANE_SPAWN_DENY_TOOLS, ...(access.isOpen ? [] : ['Bash'])];
      const tools = allowTools.length > 0 ? [...new Set([...allowTools, ...access.tools])] : [];
      const posture = isClaude && !omitDefaultPostureArgs ? buildLanePermissions({ denyTools, allowTools: tools }) : null;
      const unscopedPermissions = effectivePermissions ?? posture?.permissions ?? null;
      const basePermissions = unscopedPermissions && isClaude ? withLaneAccessRules(unscopedPermissions, access) : unscopedPermissions;
      const laneMcp = hookRouter ? await prepareMcp({ laneArgs: omitDefaultPostureArgs ? extraArgs : (posture?.args ?? []), agent }) : null;
      const emptyLaneHome = isKimi && !laneMcp?.scratchAgentHome ? await makeEmptyLaneAgentHome() : null;
      const scratchAgentHome = laneMcp?.scratchAgentHome ?? emptyLaneHome?.scratchAgentHome ?? null;
      const permissions = basePermissions && laneMcp ? withAllowRules(basePermissions, laneMcp.posture.allowRules) : basePermissions;
      const standalone = !hookRouter && !omitDefaultPostureArgs && permissions ? await writeStandaloneDenySettings(permissions, []) : null;
      const hookTools = [...saneYoloHookTools, ...(laneMcp ? [laneMcp.posture.hookTool] : [])];
      const promptLaunch = headlessPromptLaunch(agent, prompt);
      if (isCodex) await fsPromises.writeFile(path.join(cwd, CODEX_PROMPT_FILENAME), prompt, 'utf8');
      const agentExtraArgs = isCodex && laneMcp ? [...extraArgs, ...laneMcp.posture.args] : extraArgs;
      const extraClaudeArgs = laneAgentArgs({ agent, isClaude, isCodex, extraArgs: agentExtraArgs, model, effort, postureArgs: [...(posture?.args ?? []), ...(laneMcp?.posture.args ?? [])], standaloneArgs: standalone?.args ?? [], laneDir: cwd });
      extraClaudeArgs.push(...promptLaunch.args);
      const options: SessionOptions = {
        ...(hookTools.length > 0 ? { hookTools } : {}),
        id,
        name,
        path: cwd,
        agent,
        dangerouslySkipPermissions: skipPermissions,
        ...(laneMcp?.posture.bypassHookTrust ? { bypassHookTrust: true } : {}),
        extraClaudeArgs,
        initialPrompt: promptLaunch.initialPrompt,
        ephemeral: true,
        requiresHooks: true,
        settingsPermissions: permissions,
        spawnEnv: { ...mergedSpawnEnv, ...access.env },
        replayBufferKB,
        hookRouter,
        getHookPort,
        ...(scratchAgentHome ? { scratchAgentHome } : {}),
        ...(isCodex ? { isCleanHome: true } : {}),
        ...(accountHomeFor && isClaude ? { resolveAccountHome: () => accountHomeFor(agent) } : {}),
      };
      try {
        const laneSession = createSession(options);
        registerEphemeralSession({
          map: sessions, id, sess: laneSession, closeSessionDataClients, logPrefix: laneName, name, recordLane,
        });
        await awaitSessionExit(laneSession, { signal, spawnGate });
      } finally {
        if (standalone) await standalone.cleanup();
        if (laneMcp) await laneMcp.cleanup();
        if (emptyLaneHome) await emptyLaneHome.cleanup();
      }
    }
  };
}

async function readLaneResultFile(resultPath: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await fsPromises.readFile(resultPath, 'utf8'));
  } catch {
    return null;
  }
}

export {
  LANE_SPAWN_DENY_TOOLS, RESEARCH_LANE_DENY_RULES, createLaneSpawn,
  hooksPathPinnedSpawnEnv, makeLaneGhConfigDirectory, makeLaneWorkDir, readLaneResultFile,
};
export type { LaneSpawn };
