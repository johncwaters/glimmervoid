import { DEFAULT_BRANCH_GC_PREFIXES } from '../core/branch-gc-core.ts';
import type { CustomAgentDeclaration } from '../../shared/contracts/index.ts';
import type { SplitBoardPair, SplitShellPair } from '../../shared/contracts/browser-config.ts';
import { DEFAULT_WORKFLOW_MAX_CONCURRENT_SESSIONS } from '../../shared/contracts/workflows.ts';
import type { WorkflowRule } from '../../shared/contracts/workflows.ts';
import { DEFAULT_SESSION_MEMORY_RESERVE_MB } from '../core/memory-admission-core.ts';
import { DEFAULT_WORKTREE_DISK_RESERVE_GB } from '../core/disk-headroom-core.ts';
import { DEFAULT_WHISPER_MODEL } from '../../shared/contracts/speech.ts';
import type { DictationEngine } from '../../shared/contracts/speech.ts';
import type { ProjectEntry, GlimmervoidConfig } from './config-types.ts';
import { PACK_SCHEDULED_SESSIONS_DEFAULT, PHONE_VIEW_KEYS_DEFAULT, SKIP_PERMISSIONS_BY_DEFAULT, SPAWNED_SESSIONS_DEFAULT, VIEW_KEYS_DEFAULT } from '../../shared/settings-ranges.ts';

const DEFAULT_CONFIG = {
  port: 3000,
  debugMode: false,
  linkPreviews: true,
  dictationEngine: 'browser' as DictationEngine,
  dictationWhisperModel: DEFAULT_WHISPER_MODEL,
  viewTabOrder: [] as string[],
  viewKeys: [...VIEW_KEYS_DEFAULT],
  phoneViewKeys: [...PHONE_VIEW_KEYS_DEFAULT],
  operatorTimezone: null as string | null,
  sessionOrder: [] as string[],
  hiddenAgents: [] as string[],
  splitBoards: [] as SplitBoardPair[],
  splitShells: [] as SplitShellPair[],

  sessionMemoryReserveMB: DEFAULT_SESSION_MEMORY_RESERVE_MB,

  worktreeDiskReserveGB: DEFAULT_WORKTREE_DISK_RESERVE_GB,

  packScheduledSessionsMax: PACK_SCHEDULED_SESSIONS_DEFAULT,

  spawnedSessionsMax: SPAWNED_SESSIONS_DEFAULT,

  taskTitle: {
    refiner: { enabled: true },
  },
  telemetry: {
    enabled: true,
  },
  vault: {
    manager: 'age',
    lookIn: '',
  },

  checkForUpdates: true,

  autoResume: true,

  skipPermissionsByDefault: SKIP_PERMISSIONS_BY_DEFAULT,

  saneYolo: true,
  saneYoloUnreadablePaths: [] as string[],
  sandboxAllowedHosts: [] as string[],
  sandboxWeakerNetworkIsolation: false,

  worktree: {
    root: '',
    share: ['.env*', '.claude'],
    integrationBranch: null as string | null,
  },
  shareCommitProvenance: true,
  branchGc: {
    prefixes: [...DEFAULT_BRANCH_GC_PREFIXES],
    dryRun: false,
    deleteUnmerged: false,
  },
  repoRoots: [] as string[],

  customAgents: [] as CustomAgentDeclaration[],
  packs: [] as string[],

  remote: {
    port: null as number | null,

    publicHost: '',

    allowedOrigins: [] as string[],
  },
  workflows: {
    enabled: true,
    maxConcurrentSessions: DEFAULT_WORKFLOW_MAX_CONCURRENT_SESSIONS,
    rules: [] as WorkflowRule[],
  },
  projects: [] as ProjectEntry[],
};

type DefaultConfig = typeof DEFAULT_CONFIG;

const DEFAULT_CONFIG_BY_KEY: GlimmervoidConfig = DEFAULT_CONFIG;

export { DEFAULT_CONFIG, DEFAULT_CONFIG_BY_KEY };
export type { DefaultConfig };
