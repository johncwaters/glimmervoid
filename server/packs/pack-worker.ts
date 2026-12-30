import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { HookRouter } from '../../detection/hook-source.ts';
import type { Session, SessionOptions } from '../../session/sessions.ts';
import type { SessionAccountHome } from '../../session/core/agent-account-core.ts';
import { choiceSelection, selectionArgs } from '../../shared/agent-models-core.ts';
import { clock } from '../../shared/clock.ts';
import { PackStoreValue } from '../../shared/contracts/pack-bridge.ts';
import { WORKER_ITEM_MAX_CHARS } from '../../shared/contracts/pack-engine.ts';
import { WORKER_RESULT_FILENAME } from '../../shared/contracts/pack.ts';
import type { PackOnDisk, PackWorker } from '../../shared/contracts/pack.ts';
import type { UntrustedItem } from '../../shared/contracts/untrusted-payload.ts';
import { LANE_ENVIRONMENT_ARGS, absolutePathReadRule } from '../../shared/lane-report-core.ts';
import { errorMessage } from '../../shared/text.ts';
import { parseJsonOrNull } from '../core/json-core.ts';
import type { HookToolConfig } from '../hook-tools.ts';
import { makeHostScratchDirectory } from '../host-scratch.ts';
import { ACCEPT_EDITS_MODE, laneAccessEnvBlocker } from '../lanes/core/lane-permissions-core.ts';
import type { LaneAccessConfig } from '../lanes/core/lane-permissions-core.ts';
import { drainPending, firstLine, raceWithAbort } from '../lanes/ephemeral-session.ts';
import type { RecordLane, SpawnGate } from '../lanes/ephemeral-session.ts';
import { LANE_SPAWN_DENY_TOOLS, RESEARCH_LANE_DENY_RULES, createLaneSpawn } from '../lanes/lane-spawn.ts';
import type { LaneSpawn } from '../lanes/lane-spawn.ts';
import { writeUntrustedPayload } from '../lanes/untrusted-payload.ts';
import { packFileText, workerPromptText, workerRunRef } from './core/pack-core.ts';
import { failedRun, firstCharacters } from './pack-command.ts';
import type { PackRunOutcome } from './pack-command.ts';
import type { PackCommandSettings } from './pack-settings.ts';

const WORKER_AGENT_ID = 'claude-code';
const PACK_WORKER_LANE_NAME = 'packs';
const WORKER_PROMPT_FILENAME = 'prompt.txt';
const WORK_DIR_PREFIX = 'glimmervoid-pack-worker-';
const RESULT_MAX_BYTES = 1024 * 1024;
const GLIMMERVOID_MCP_RULE = 'mcp__glimmervoid';
const CLOSED_WORKER_TOOLS: readonly string[] = Object.freeze(['Read', 'Write']);
const CLOSED_WORKER_DENY_RULES: readonly string[] = Object.freeze([...LANE_SPAWN_DENY_TOOLS, 'Bash', GLIMMERVOID_MCP_RULE]);
const RESEARCH_WORKER_TOOLS: readonly string[] = Object.freeze(['Read', 'Write', 'Glob', 'Grep', 'Bash', 'WebSearch', 'WebFetch', 'Agent']);
const RESEARCH_WORKER_DENY_RULES: readonly string[] = Object.freeze([...RESEARCH_LANE_DENY_RULES, GLIMMERVOID_MCP_RULE]);
const WORKER_BOOTSTRAP_PROMPT = `Read ${WORKER_PROMPT_FILENAME} in the current directory and follow its instructions.`;
const RESEARCH_ACCESS_KEY = 'github.readToken';
const BUDGET_KEY = 'usage.budget';

export function researchWorkerBlocker({ readToken }: Pick<LaneAccessConfig, 'readToken'>, inheritedEnv: Readonly<Record<string, string | undefined>>): string | null {
  if (!readToken) return 'needs a GitHub read token: set one in Settings, GitHub, or GLIMMERVOID_GITHUB_READ_TOKEN';
  const envBlocker = laneAccessEnvBlocker(inheritedEnv);
  return envBlocker === null ? null : `cannot read GitHub while ${envBlocker} is set in Glimmervoid's environment`;
}

type WorkerRun = { pack: PackOnDisk; worker: PackWorker; items: readonly UntrustedItem[]; signal: AbortSignal };
type WorkerSpawn = (options: { worker: PackWorker; name: string; workDir: string; signal: AbortSignal }) => ReturnType<LaneSpawn>;

interface PackWorkerSpawnDependencies {
  sessions: Map<string, unknown>;
  closeSessionDataClients: (id: string) => void;
  hookRouter: Pick<HookRouter, 'register' | 'unregister'> | null;
  getHookPort: (() => number | null) | null;
  spawnGate: SpawnGate;
  recordLane: RecordLane;
  hookToolConfig: HookToolConfig;
  getLaneAccessConfig: () => LaneAccessConfig;
  accountHomeFor: (agentId: string) => SessionAccountHome;
  makeSession?: (options: SessionOptions) => Session;
}

async function withoutMcp(): Promise<null> {
  return null;
}

export function createPackWorkerSpawn(dependencies: PackWorkerSpawnDependencies): WorkerSpawn {
  const { sessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane, hookToolConfig, getLaneAccessConfig, accountHomeFor, makeSession } = dependencies;
  const spawnClosed = createLaneSpawn({
    laneName: PACK_WORKER_LANE_NAME, getSaneYoloUnreadablePaths: () => hookToolConfig.saneYoloUnreadablePaths ?? [],
    sessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane, allowTools: CLOSED_WORKER_TOOLS, settingsPermissions: { deny: [...CLOSED_WORKER_DENY_RULES], defaultMode: ACCEPT_EDITS_MODE }, accountHomeFor, prepareMcp: withoutMcp, createSession: makeSession,
  });

  async function spawnResearch({ worker, name, workDir, signal }: Parameters<WorkerSpawn>[0]) {
    const spawn = createLaneSpawn({
      sessions, closeSessionDataClients, hookRouter, getHookPort, spawnGate, recordLane, laneName: PACK_WORKER_LANE_NAME,
      getSaneYoloUnreadablePaths: () => hookToolConfig.saneYoloUnreadablePaths ?? [],
      accountHomeFor, prepareMcp: withoutMcp, createSession: makeSession,
      getLaneAccessConfig: () => {
        const access = getLaneAccessConfig();
        return { ...access, extraFetchDomains: [...new Set([...access.extraFetchDomains, ...worker.fetchDomains])] };
      },
    });
    const workDirReadRules = ['Read', 'Glob', 'Grep'].map((tool) => absolutePathReadRule(workDir).replace(/^Read/, tool));
    return spawn({
      id: `${PACK_WORKER_LANE_NAME}:${randomUUID()}`, name, cwd: workDir,
      spawnEnv: { GLIMMERVOID_POSTHOG_API_KEY: '', GLIMMERVOID_TELEGRAM_BOT_TOKEN: '', CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0' },
      extraArgs: ['-p', ...selectionArgs(choiceSelection(WORKER_AGENT_ID, { model: worker.model ?? null, effort: null })), ...LANE_ENVIRONMENT_ARGS, '--tools', RESEARCH_WORKER_TOOLS.join(','), '--allowedTools', ...workDirReadRules, '--disallowedTools', ...RESEARCH_WORKER_DENY_RULES],
      settingsPermissions: { deny: [...RESEARCH_WORKER_DENY_RULES], defaultMode: ACCEPT_EDITS_MODE },
      omitDefaultPostureArgs: true,
      signal, prompt: WORKER_BOOTSTRAP_PROMPT,
    });
  }

  return async (options) => {
    if (options.worker.access === 'research') return spawnResearch(options);
    return spawnClosed({ id: `${PACK_WORKER_LANE_NAME}:${randomUUID()}`, name: options.name, cwd: options.workDir, prompt: WORKER_BOOTSTRAP_PROMPT, model: options.worker.model ?? null, signal: options.signal });
  };
}

async function readResult(workDir: string): Promise<PackRunOutcome> {
  const resultPath = path.join(workDir, WORKER_RESULT_FILENAME);
  const stat = await fs.lstat(resultPath).catch(() => null);
  if (stat === null || !stat.isFile()) return failedRun(`ended without writing ${WORKER_RESULT_FILENAME}`);
  if (stat.size > RESULT_MAX_BYTES) return failedRun(`wrote a ${WORKER_RESULT_FILENAME} of ${stat.size} bytes; at most ${RESULT_MAX_BYTES} are read`);
  const workerResult = PackStoreValue.safeParse(parseJsonOrNull(await fs.readFile(resultPath, 'utf8')));
  if (!workerResult.success || workerResult.data === null || workerResult.data === undefined) return failedRun(`wrote no JSON value to ${WORKER_RESULT_FILENAME}`);
  return { ok: true, output: workerResult.data };
}

export function createPackWorkerRunner({ spawn, commandSettings, researchBlocker, budgetHoldReason }: {
  spawn: WorkerSpawn;
  commandSettings: (pack: PackOnDisk, commandRef: string) => Promise<PackCommandSettings>;
  researchBlocker: () => string | null;
  budgetHoldReason: () => Promise<string | null>;
}) {
  async function writeWorkFiles(workDir: string, { pack, worker, items }: WorkerRun, textSettings: Readonly<Record<string, string>>): Promise<void> {
    await writeUntrustedPayload(workDir, { trust: 'untrusted', source: `pack:${pack.header.name}`, fetchedAt: clock.now().toISOString(), items: [...items] }, WORKER_ITEM_MAX_CHARS);
    await fs.writeFile(path.join(workDir, WORKER_PROMPT_FILENAME), workerPromptText(packFileText(pack, worker.prompt), textSettings), 'utf8');
  }

  return async function runWorker(workerRun: WorkerRun): Promise<PackRunOutcome> {
    const { pack, worker, signal } = workerRun;
    const blocker = worker.access === 'research' ? researchBlocker() : null;
    if (blocker !== null) return failedRun(blocker, { missingKeys: [RESEARCH_ACCESS_KEY] });
    const holdReason = await budgetHoldReason();
    if (holdReason !== null) return failedRun(holdReason, { missingKeys: [BUDGET_KEY] });
    const settings = await commandSettings(pack, workerRunRef(worker.id));
    if (settings.unreadable !== null) return failedRun(`did not run: ${settings.unreadable}`);
    const workDir = await makeHostScratchDirectory(WORK_DIR_PREFIX);
    let pendingSpawn: Promise<unknown> | null = null;
    try {
      await writeWorkFiles(workDir, workerRun, settings.env);
      return await raceWithAbort<PackRunOutcome>({
        timeoutMs: worker.timeoutSeconds * 1000,
        onTimeout: () => failedRun(`timed out after ${worker.timeoutSeconds}s`, { isTimedOut: true }),
        onEmpty: () => failedRun('was stopped'),
        onPending: (pending) => { pendingSpawn = pending; },
        start: async (timeoutSignal) => {
          const runSignal = AbortSignal.any([signal, timeoutSignal]);
          if (runSignal.aborted) return undefined;
          const earlyExit = await spawn({ worker, name: `${pack.header.name}: ${worker.label}`, workDir, signal: runSignal });
          if (runSignal.aborted) return undefined;
          const workerOutcome = await readResult(workDir);
          return workerOutcome.ok || !earlyExit ? workerOutcome : failedRun(firstCharacters(earlyExit));
        },
      });
    } catch (error) {
      return failedRun(firstCharacters(firstLine(errorMessage(error))) || 'could not run');
    } finally {
      await drainPending(pendingSpawn);
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

export type RunPackWorker = ReturnType<typeof createPackWorkerRunner>;
