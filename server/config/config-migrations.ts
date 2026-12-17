import os from 'node:os';
import path from 'node:path';
import { BranchGcFileSettings, configIssueMessage } from '../../shared/contracts/index.ts';
import { dropRetiredProvider } from '../../shared/retired-provider-core.ts';
import { repoParts } from '../../shared/contracts/github-ids.ts';
import { isRecord } from '../../shared/coerce.ts';
import { isPathInside } from '../../shared/paths.ts';
import { vaultManagerOf } from '../../shared/contracts/secrets.ts';
import { DEFAULT_LOCAL_ACCOUNT_LABEL, defaultAccountLabelOf, isEmailShapedLabel, shownLocalAccountLabelOf } from '../../shared/contracts/agent-accounts.ts';
import { CONNECT_RECIPES } from '../agent-login/core/agent-connect-core.ts';
import { ConnectableAgent } from '../../shared/contracts/control-messages.ts';
import type { GlimmervoidConfig } from './config-types.ts';
import { PackAgentClis } from '../../shared/contracts/pack.ts';
import { DEFAULT_CONFIG } from './config-defaults.ts';
import type { DefaultConfig } from './config-defaults.ts';

type BranchGcBlock = DefaultConfig['branchGc'];

function collectBranchGcIssues(branchGc: unknown): { block: BranchGcBlock; issues: string[] } {
  if (!isRecord(branchGc)) return { block: { ...DEFAULT_CONFIG.branchGc }, issues: [] };
  const accepted: Record<string, unknown> = {};
  const issues: string[] = [];
  for (const [field, value] of Object.entries(branchGc)) {
    if (!Object.hasOwn(BranchGcFileSettings.shape, field)) {
      issues.push(`[config] Ignoring unknown branchGc.${field}; it is not a branchGc setting, so the default block applies.`);
      continue;
    }
    const parsed = BranchGcFileSettings.safeParse({ [field]: value });
    if (!parsed.success) {
      issues.push(`[config] Ignoring invalid branchGc.${field}; using the default instead: ${configIssueMessage(parsed.error)}`);
      continue;
    }
    accepted[field] = value;
  }
  return { block: { ...DEFAULT_CONFIG.branchGc, ...accepted }, issues };
}

function resolveBranchGc(branchGc: unknown): BranchGcBlock {
  return collectBranchGcIssues(branchGc).block;
}

function resolveBranchGcAndWarn(branchGc: unknown): BranchGcBlock {
  const resolved = collectBranchGcIssues(branchGc);
  for (const issue of resolved.issues) console.warn(issue);
  return resolved.block;
}

const RETIRED_WARGAMES_SEATS_FOLDER = 'glimmervoid-wargames-seats';
const RETIRED_PROJECT_FLAGS = Object.freeze(['unconfined', 'unguarded']);

function retiredGuardrailKeysWarning(config: GlimmervoidConfig): string | null {
  const projects: unknown[] = Array.isArray(config.projects) ? config.projects : [];
  const guardrails = config.guardrails;
  const retiredKeys = [
    ...(Object.hasOwn(config, 'sandbox') ? ['sandbox'] : []),
    ...(isRecord(guardrails) ? Object.keys(guardrails).filter((key) => key !== 'unreadablePaths').map((key) => `guardrails.${key}`) : []),
    ...RETIRED_PROJECT_FLAGS.filter((key) => projects.some((project) => isRecord(project) && Object.hasOwn(project, key))).map((key) => `projects[].${key}`),
  ];
  if (retiredKeys.length === 0) return null;
  return `[sane-yolo] config.json still has ${retiredKeys.join(', ')}; these keys are ignored (unreadablePaths moved to saneYoloUnreadablePaths)`;
}

function isAbsoluteOrHomePath(entry: unknown): entry is string {
  if (typeof entry !== 'string') return false;
  const trimmedEntry = entry.trim();
  return trimmedEntry === '~' || trimmedEntry.startsWith('~/') || path.isAbsolute(trimmedEntry);
}

function migrateGuardrailsUnreadablePaths(config: GlimmervoidConfig): string | null {
  const guardrails = config.guardrails;
  if (!isRecord(guardrails) || !Object.hasOwn(guardrails, 'unreadablePaths')) return null;
  const { unreadablePaths: legacyUnreadablePaths, ...remainingGuardrails } = guardrails;
  config.guardrails = remainingGuardrails;
  if (config.saneYoloUnreadablePaths !== undefined) return '[config] Dropped guardrails.unreadablePaths: saneYoloUnreadablePaths is already set and takes its place.';
  const legacyEntries: unknown[] = Array.isArray(legacyUnreadablePaths) ? legacyUnreadablePaths : [];
  config.saneYoloUnreadablePaths = legacyEntries.filter(isAbsoluteOrHomePath);
  return '[config] Moved guardrails.unreadablePaths to saneYoloUnreadablePaths: Sane YOLO now refuses reads of those folders.';
}

function dropRetiredUpdateChannel(config: GlimmervoidConfig): string | null {
  if (!Object.hasOwn(config, 'updateChannel')) return null;
  delete config.updateChannel;
  return '[config] Removed updateChannel: Glimmervoid now updates only to published releases.';
}

function dropRetiredBenchmarks(config: GlimmervoidConfig): string | null {
  if (!Object.hasOwn(config, 'benchmarks')) return null;
  delete config.benchmarks;
  return '[config] Removed benchmarks: Benchmarks and Arena have been removed.';
}

function dropRetiredHintCards(config: GlimmervoidConfig): string | null {
  if (!Object.hasOwn(config, 'hintCards')) return null;
  delete config.hintCards;
  return '[config] Removed hintCards: hint cards folded into Usage, Your day.';
}

function dropRetiredPlanReview(config: GlimmervoidConfig): string | null {
  if (!Object.hasOwn(config, 'planReview')) return null;
  delete config.planReview;
  return '[config] Removed planReview: the plan view is gone and plans go through boards.';
}

function dropRetiredCommunity(config: GlimmervoidConfig): string | null {
  const laneAccounts = config.laneAccounts ?? {};
  const droppedValues = [
    ...(Object.hasOwn(config, 'community') ? [`community (was ${JSON.stringify(Reflect.get(config, 'community'))})`] : []),
    ...(Object.hasOwn(laneAccounts, 'community') ? [`laneAccounts.community (was ${JSON.stringify(laneAccounts.community)})`] : []),
  ];
  if (droppedValues.length === 0) return null;
  Reflect.deleteProperty(config, 'community');
  delete laneAccounts.community;
  if (Object.keys(laneAccounts).length === 0) delete config.laneAccounts;
  return `[config] Removed ${droppedValues.join(' and ')}: Community is now the posthog-community pack; install it from the Packs tab and enter what you need in its settings.`;
}

function dropRetiredCoherence(config: GlimmervoidConfig): string | null {
  if (!Object.hasOwn(config, 'coherence')) return null;
  delete config.coherence;
  return '[config] Removed coherence: Glimmervoid no longer runs Coherence in sessions.';
}

function dropRetiredIssues(config: GlimmervoidConfig): string | null {
  if (!Object.hasOwn(config, 'issues')) return null;
  delete config.issues;
  return '[config] Removed issues: the Issues tab is gone.';
}

function dropRetiredSessionChat(config: GlimmervoidConfig): string | null {
  if (!Object.hasOwn(config, 'sessionChat')) return null;
  Reflect.deleteProperty(config, 'sessionChat');
  return '[config] Removed sessionChat: the Chat page is gone; prompts and questions appear in the agent\'s own terminal.';
}

function dropRetiredHosts(config: GlimmervoidConfig): string | null {
  if (!Object.hasOwn(config, 'hosts')) return null;
  delete config.hosts;
  return '[config] Removed hosts: linked hosts are gone; sessions on those machines keep running there.';
}

function dropRetiredCoderSessions(config: GlimmervoidConfig): string | null {
  const projects = Array.isArray(config.projects) ? config.projects : [];
  const keptProjects = projects.filter((project) => !Object.hasOwn(project, 'environment'));
  const droppedProjectCount = projects.length - keptProjects.length;
  const droppedKeys = ['coder', 'remoteSessions'].filter((key) => Object.hasOwn(config, key));
  if (droppedProjectCount === 0 && droppedKeys.length === 0) return null;
  for (const key of droppedKeys) Reflect.deleteProperty(config, key);
  if (droppedProjectCount > 0) config.projects = keptProjects;
  const removed = [...droppedKeys, ...(droppedProjectCount > 0 ? [`${droppedProjectCount} Coder workspace session${droppedProjectCount === 1 ? '' : 's'}`] : [])];
  return `[config] Removed ${removed.join(', ')}: remote Coder sessions are gone; delete leftover gv-* workspaces with coder delete.`;
}

function isRetiredSecretReference(entry: unknown): boolean {
  return isRecord(entry) && Object.hasOwn(entry, 'reference');
}

function dropRetiredSecretReferences(config: GlimmervoidConfig): string | null {
  const byProject = isRecord(config.secrets) ? config.secrets.byProject : null;
  if (!isRecord(byProject)) return null;
  let droppedCount = 0;
  for (const [project, entries] of Object.entries(byProject)) {
    if (!isRecord(entries)) continue;
    const keptEntries = Object.fromEntries(Object.entries(entries).filter(([, entry]) => !isRetiredSecretReference(entry)));
    droppedCount += Object.keys(entries).length - Object.keys(keptEntries).length;
    if (Object.keys(keptEntries).length === 0) delete byProject[project];
    if (Object.keys(keptEntries).length > 0) byProject[project] = keptEntries;
  }
  if (droppedCount === 0) return null;
  return `[config] Removed ${droppedCount} saved secret approval${droppedCount === 1 ? '' : 's'} that named a vault item: secrets now read from the vault set in Settings > Vault, so each name asks again once.`;
}


function retiredVaultCompanionMessage(vault: Record<string, unknown>): string | null {
  const droppedKeys = (['host', 'port', 'token'] as const).filter((key) => Object.hasOwn(vault, key));
  if (droppedKeys.length === 0) return null;
  for (const key of droppedKeys) delete vault[key];
  return `[config] Removed ${droppedKeys.map((key) => `vault.${key}`).join(', ')}: the 1Password vault companion is gone, and secrets read from the vault set in Settings > Vault.`;
}

function explicitVaultManagerMessage(vault: Record<string, unknown>): string | null {
  const managerFromLookIn = vaultManagerOf({ lookIn: vault.lookIn });
  const isOnePasswordWithoutVault = vault.manager === '1password' && managerFromLookIn === 'age';
  if (vault.manager !== undefined && !isOnePasswordWithoutVault) return null;
  vault.manager = managerFromLookIn;
  if (managerFromLookIn === '1password') return '[config] Set vault.manager to 1password: the Glimmervoid vault is now the default source, and your 1Password vault stays in use.';
  return '[config] Secrets now read from the Glimmervoid vault on this machine: no 1Password vault was set. Change it under Settings > Vault.';
}

function migrateVaultSettings(config: GlimmervoidConfig): string | null {
  const vault: unknown = config.vault;
  if (!isRecord(vault)) return null;
  const messages = [retiredVaultCompanionMessage(vault), explicitVaultManagerMessage(vault)].filter((message) => message !== null);
  return messages.length === 0 ? null : messages.join('\n');
}

interface KeyMove {
  from: string;
  to: string;
}

interface KeyMoveOutcome {
  movedKeys: KeyMove[];
  droppedKeys: KeyMove[];
}

function moveKeysIntoBlock(source: Record<string, unknown>, block: Record<string, unknown>, moves: readonly KeyMove[]): KeyMoveOutcome {
  const outcome: KeyMoveOutcome = { movedKeys: [], droppedKeys: [] };
  for (const move of moves) {
    if (!Object.hasOwn(source, move.from)) continue;
    const movedValue = source[move.from];
    delete source[move.from];
    if (block[move.to] !== undefined) {
      outcome.droppedKeys.push(move);
      continue;
    }
    block[move.to] = movedValue;
    outcome.movedKeys.push(move);
  }
  return outcome;
}

function keyMoveMessage(outcome: KeyMoveOutcome, describeKey: (move: KeyMove) => { from: string; to: string }): string | null {
  const moved = outcome.movedKeys.map(describeKey).map((path) => `${path.from} to ${path.to}`);
  const dropped = outcome.droppedKeys.map(describeKey).map((path) => `${path.from} (${path.to} is already set and takes its place)`);
  const parts = [moved.length > 0 ? `Moved ${moved.join(', ')}` : '', dropped.length > 0 ? `Dropped ${dropped.join(', ')}` : ''].filter((part) => part !== '');
  if (parts.length === 0) return null;
  return `[config] ${parts.join('. ')}.`;
}

function blockOf(config: Record<string, unknown>, blockName: string): Record<string, unknown> {
  const existingBlock = config[blockName];
  if (isRecord(existingBlock)) return existingBlock;
  const createdBlock: Record<string, unknown> = {};
  config[blockName] = createdBlock;
  return createdBlock;
}

function moveWatcherUrlToRemote(config: Record<string, unknown>): string | null {
  if (!Object.hasOwn(config, 'watcher')) return null;
  const watcher = config.watcher;
  delete config.watcher;
  if (!isRecord(watcher) || !Object.hasOwn(watcher, 'url')) return '[config] Removed the empty watcher block: a doorman on another machine is now remote.doormanUrl.';
  const outcome = moveKeysIntoBlock(watcher, blockOf(config, 'remote'), [{ from: 'url', to: 'doormanUrl' }]);
  return keyMoveMessage(outcome, (move) => ({ from: `watcher.${move.from}`, to: `remote.${move.to}` }));
}

const WORKTREE_KEY_MOVES: readonly KeyMove[] = Object.freeze([
  { from: 'worktreeRoot', to: 'root' },
  { from: 'worktreeShare', to: 'share' },
  { from: 'integrationBranch', to: 'integrationBranch' },
]);

const RETIRED_SETTING_PATHS: readonly string[] = Object.freeze([
  'detectBackgroundAgents',
  'recordSignals',
  'trace',
  'detectScheduledWakeups',
  'worktree.autoRebase',
  'worktree.syncOnStart',
  'worktree.cloneDependencies',
  'worktree.rerere',
  'worktreeAutoRebase',
  'worktreeSyncOnStart',
  'worktreeCloneDependencies',
  'worktreeRerere',
  'telegramNotifications',
  'slack.enabled',
  'usage.yourDay',
  'posthog.intervalMinutes',
  'posthog.investigationTimeoutSeconds',
  'posthog.fixTimeoutSeconds',
  'posthog.userEscalationThreshold',
  'posthog.trafficSpikeMultiplier',
  'posthog.trafficSpikeMinUsers',
  'posthog.trafficSpikeCooldownMinutes',
  'posthog.trafficSpikeBaselineDays',
  'posthog.recurrenceDedupe',
  'posthog.recurrenceWindowDays',
  'posthog.transientRecurrenceLimit',
  'usage.vendors',
  'usage.scanIntervalMinutes',
  'usage.warehouseRetainDays',
  'usage.sessionBlockHours',
  'usage.fetchPricing',
  'usage.planLimits',
  'usage.costMode',
  'notifyDebounceMs',
  'phoneEscalationMs',
  'branchGc.enabled',
  'branchGc.worktrees',
  'branchGc.staleDays',
  'branchGc.intervalMs',
  'taskTitle.refiner.model',
  'taskTitle.refiner.minIntervalSeconds',
  'taskTitle.refiner.timeoutSeconds',
  'questionManager',
  'laneAccounts.question-manager',
  'replayBufferKB',
  'cursorBlink',
  'workflows.maxActionsPerPoll',
]);

function deleteRetiredPath(root: Record<string, unknown>, dottedPath: string): boolean {
  const segments = dottedPath.split('.');
  const parents: { container: Record<string, unknown>; key: string }[] = [];
  let cursor: Record<string, unknown> = root;
  for (const segment of segments.slice(0, -1)) {
    const next = cursor[segment];
    if (!isRecord(next)) return false;
    parents.push({ container: cursor, key: segment });
    cursor = next;
  }
  const leaf = segments[segments.length - 1];
  if (!Object.hasOwn(cursor, leaf)) return false;
  delete cursor[leaf];
  for (let index = parents.length - 1; index >= 0; index -= 1) {
    const { container, key } = parents[index];
    const child = container[key];
    if (!isRecord(child) || Object.keys(child).length > 0) break;
    delete container[key];
  }
  return true;
}

function dropRetiredSettings(config: Record<string, unknown>): string | null {
  const dropped = RETIRED_SETTING_PATHS.filter((settingPath) => deleteRetiredPath(config, settingPath));
  if (dropped.length === 0) return null;
  return `[config] Removed ${dropped.join(', ')}: Glimmervoid now owns these behaviors.`;
}

function dropRetiredProjectFlags(config: Record<string, unknown>): string | null {
  const projects = Array.isArray(config.projects) ? config.projects.filter(isRecord) : [];
  const flaggedProjects = projects.filter((project) => Object.hasOwn(project, 'questionManagerOn'));
  if (flaggedProjects.length === 0) return null;
  for (const project of flaggedProjects) delete project.questionManagerOn;
  return '[config] Removed projects[].questionManagerOn: the question manager is gone; agent questions always come to you.';
}

function retiredWargamesMatchFolderOf(project: unknown): string | null {
  if (!isRecord(project) || typeof project.path !== 'string') return null;
  const seatsRoot = path.join(os.tmpdir(), RETIRED_WARGAMES_SEATS_FOLDER);
  if (!isPathInside(seatsRoot, project.path, { allowEqual: false, foldCase: process.platform === 'win32' })) return null;
  const matchFolderName = path.relative(seatsRoot, path.resolve(project.path)).split(path.sep)[0] ?? '';
  return matchFolderName === '' ? null : path.join(seatsRoot, matchFolderName);
}

function isWargamesSeat(project: unknown): boolean {
  if (isRecord(project) && project.attentionOwner === 'wargames') return true;
  return retiredWargamesMatchFolderOf(project) !== null;
}

function dropRetiredWargamesSeats(config: Record<string, unknown>, retiredMatchFolders: string[]): string | null {
  if (!Array.isArray(config.projects)) return null;
  const keptProjects = config.projects.filter((project) => !isWargamesSeat(project));
  const droppedSeatCount = config.projects.length - keptProjects.length;
  if (droppedSeatCount === 0) return null;
  retiredMatchFolders.push(...new Set(config.projects.map(retiredWargamesMatchFolderOf).filter((folder) => folder !== null)));
  config.projects = keptProjects;
  return `[config] Removed ${droppedSeatCount} Wargames seat session${droppedSeatCount === 1 ? '' : 's'}: Wargames is gone.`;
}

function parentLinkOfBranchOf(branchOf: Record<string, unknown>): Record<string, unknown> {
  return { sessionId: branchOf.parentId, box: { id: branchOf.aboutBoxId, title: branchOf.aboutTitle } };
}

function moveLegacyBranchLinks(config: Record<string, unknown>): string | null {
  const projects = Array.isArray(config.projects) ? config.projects.filter(isRecord) : [];
  const linkedProjects = projects.filter((project) => Object.hasOwn(project, 'branchOf'));
  if (linkedProjects.length === 0) return null;
  for (const project of linkedProjects) {
    if (!Object.hasOwn(project, 'parent') && isRecord(project.branchOf)) project.parent = parentLinkOfBranchOf(project.branchOf);
    delete project.branchOf;
  }
  return `[config] Moved projects[].branchOf to projects[].parent on ${linkedProjects.length} project(s).`;
}

function nestWorktreeKeys(config: Record<string, unknown>): string | null {
  if (!WORKTREE_KEY_MOVES.some((move) => Object.hasOwn(config, move.from))) return null;
  const outcome = moveKeysIntoBlock(config, blockOf(config, 'worktree'), WORKTREE_KEY_MOVES);
  return keyMoveMessage(outcome, (move) => ({ from: move.from, to: `worktree.${move.to}` }));
}

function migrateTeamReviewGithubFields(teamReview: Record<string, unknown>, config: Record<string, unknown>): string[] {
  if (teamReview.enabled === false) return [];
  const moved: string[] = [];
  const legacyOrg = typeof teamReview.org === 'string' ? teamReview.org.trim() : '';
  const legacyTeam = typeof teamReview.team === 'string' ? teamReview.team.trim() : '';
  const github = isRecord(config.github) ? config.github : null;
  const hasExistingTeams = github !== null && Array.isArray(github.teams) && github.teams.length > 0;
  if (!hasExistingTeams && legacyOrg && legacyTeam) {
    const teamEntry = `${legacyOrg}/${legacyTeam}`;
    if (repoParts(teamEntry) !== null) {
      blockOf(config, 'github').teams = [teamEntry];
      moved.push(`teamReview.team to github.teams (${teamEntry})`);
    }
  }
  const hasExistingOrg = github !== null && typeof github.org === 'string' && github.org.trim() !== '';
  if (!hasExistingOrg && legacyOrg) {
    blockOf(config, 'github').org = legacyOrg;
    moved.push('teamReview.org to github.org');
  }
  const hasExistingAutoRebase = github !== null && typeof github.autoRebaseMyPrs === 'boolean';
  if (!hasExistingAutoRebase && typeof teamReview.autoRebaseMyPrs === 'boolean') {
    blockOf(config, 'github').autoRebaseMyPrs = teamReview.autoRebaseMyPrs;
    moved.push('teamReview.autoRebaseMyPrs to github.autoRebaseMyPrs');
  }
  return moved;
}

function dropRetiredTeamReview(config: Record<string, unknown>): string | null {
  const hasTeamReview = Object.hasOwn(config, 'teamReview');
  const laneAccounts = isRecord(config.laneAccounts) ? config.laneAccounts : null;
  const hasLaneAccount = laneAccounts !== null && Object.hasOwn(laneAccounts, 'team-review');
  if (!hasTeamReview && !hasLaneAccount) return null;
  const moved = hasTeamReview && isRecord(config.teamReview) ? migrateTeamReviewGithubFields(config.teamReview, config) : [];
  if (hasTeamReview) delete config.teamReview;
  if (hasLaneAccount) {
    delete laneAccounts['team-review'];
    if (Object.keys(laneAccounts).length === 0) delete config.laneAccounts;
  }
  const removed = [
    ...(hasTeamReview ? ['teamReview'] : []),
    ...(hasLaneAccount ? ['laneAccounts.team-review'] : []),
  ];
  const movedSuffix = moved.length > 0 ? ` Moved ${moved.join(', ')}.` : '';
  return `[config] Removed ${removed.join(' and ')}: Team Review has been removed.${movedSuffix}`;
}

function dropRetiredOpenRouterSetup(config: Record<string, unknown>): string | null {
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

function dropRetiredArena(config: Record<string, unknown>): string | null {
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

function moveRenamedKeys(config: Record<string, unknown>): string[] {
  return [moveWatcherUrlToRemote(config), nestWorktreeKeys(config)].filter((message) => message !== null);
}

function migrateRemoteEnabled(config: GlimmervoidConfig): string | null {
  const remote = config.remote;
  if (!isRecord(remote) || !Object.hasOwn(remote, 'enabled')) return null;
  const { enabled: wasEnabled, port: configuredPort, ...remainingRemote } = remote;
  if (wasEnabled !== true) {
    config.remote = remainingRemote;
    return '[config] Dropped remote.enabled and remote.port: the remote listener is always on, behind pairing, on a port the system picks.';
  }
  config.remote = configuredPort === undefined ? remainingRemote : { ...remainingRemote, port: configuredPort };
  return '[config] Dropped remote.enabled: the remote listener is always on, behind pairing.';
}

const LEGACY_CODEMAP_CHECK = { id: 'codemap', commandPrefix: 'glimmervoid codemap check ' };

function isLegacyCodemapCheck(check: unknown): boolean {
  return isRecord(check) && check.id === LEGACY_CODEMAP_CHECK.id && typeof check.command === 'string' && check.command.startsWith(LEGACY_CODEMAP_CHECK.commandPrefix);
}

function withoutLegacyCodemapCheck(entry: Record<string, unknown>): Record<string, unknown> | null {
  const checks = Array.isArray(entry.checks) ? entry.checks.filter((check) => !isLegacyCodemapCheck(check)) : [];
  if (checks.length === 0) return null;
  if (!isRecord(entry.gate) || !Array.isArray(entry.gate.required)) return { ...entry, checks };
  const required = entry.gate.required.filter((checkId) => checkId !== LEGACY_CODEMAP_CHECK.id);
  return { ...entry, checks, gate: { ...entry.gate, enabled: entry.gate.enabled === true && required.length > 0, required } };
}

function dropLegacyCodemapChecks(config: GlimmervoidConfig): string | null {
  const verification = config.verification;
  if (!isRecord(verification) || !isRecord(verification.repos)) return null;
  const legacyRepoKeys = Object.keys(verification.repos).filter((repoKey) => {
    const entry = isRecord(verification.repos) ? verification.repos[repoKey] : null;
    return isRecord(entry) && Array.isArray(entry.checks) && entry.checks.some(isLegacyCodemapCheck);
  });
  if (legacyRepoKeys.length === 0) return null;
  const repos: Record<string, unknown> = { ...verification.repos };
  for (const repoKey of legacyRepoKeys) {
    const entry = repos[repoKey];
    const migrated = isRecord(entry) ? withoutLegacyCodemapCheck(entry) : null;
    if (migrated) repos[repoKey] = migrated;
    if (!migrated) delete repos[repoKey];
  }
  config.verification = { ...verification, repos };
  return `[config] Dropped the codemap check from verification.repos for ${legacyRepoKeys.join(', ')}: the code map generator has been removed.`;
}

function renameEmailNamedAccounts(config: GlimmervoidConfig): string | null {
  const accounts = config.agentAccounts ?? [];
  const newLabels: string[] = [];
  const localLabels = Object.entries(config.agentLocalAccountLabels ?? {});
  const keptLocalLabels = localLabels.filter(([, label]) => !isEmailShapedLabel(label));
  if (keptLocalLabels.length < localLabels.length) {
    config.agentLocalAccountLabels = Object.fromEntries(keptLocalLabels);
    if (keptLocalLabels.length === 0) delete config.agentLocalAccountLabels;
    newLabels.push(...Array.from({ length: localLabels.length - keptLocalLabels.length }, () => DEFAULT_LOCAL_ACCOUNT_LABEL));
  }
  const renamedAccounts = accounts.map((account) => ({ ...account }));
  for (const account of renamedAccounts) {
    const agent = ConnectableAgent.safeParse(account.agent);
    if (!agent.success || !isEmailShapedLabel(account.label)) continue;
    const shownLabels = [shownLocalAccountLabelOf(config.agentLocalAccountLabels, account.agent), ...renamedAccounts.filter((other) => other.agent === account.agent && other !== account).map((other) => other.label)];
    account.label = defaultAccountLabelOf(CONNECT_RECIPES[agent.data].displayName, shownLabels);
    newLabels.push(account.label);
  }
  if (newLabels.length === 0) return null;
  config.agentAccounts = renamedAccounts;
  return `[config] Renamed ${newLabels.length} agent account${newLabels.length === 1 ? '' : 's'} named by an email to ${newLabels.join(', ')}.`;
}

function isInsideFolder(folder: string, candidate: string): boolean {
  const relativePath = path.relative(folder, candidate);
  return relativePath !== '' && !relativePath.startsWith('..') && !path.isAbsolute(relativePath);
}

function pointAccountsAtMovedFolders(config: GlimmervoidConfig, { movedFrom, movedTo, folderExists }: { movedFrom: string; movedTo: string; folderExists: (folder: string) => boolean }): string | null {
  if (path.resolve(movedFrom) === path.resolve(movedTo)) return null;
  const accounts = config.agentAccounts ?? [];
  const movedFolderOf = (folder: string) => path.join(movedTo, path.relative(movedFrom, folder));
  const movedAccounts = accounts.filter((account) => isInsideFolder(movedFrom, account.folder) && folderExists(movedFolderOf(account.folder)));
  if (movedAccounts.length === 0) return null;
  config.agentAccounts = accounts.map((account) => movedAccounts.includes(account) ? { ...account, folder: movedFolderOf(account.folder) } : account);
  return `[config] Pointed ${movedAccounts.length} agent account${movedAccounts.length === 1 ? '' : 's'} at ${movedTo}, where the login folders moved.`;
}

const ACP_ERA_BUILTIN_AGENT_IDS: readonly string[] = Object.freeze(['claude-code', 'codex', 'gemini', 'grok', 'kimi', 'qwen', 'copilot', 'opencode', 'pi', 'antigravity', 'goose', 'cursor', 'shell']);

function retiredAcpAgentIdsOf(config: Record<string, unknown>): Set<string> {
  if (!Array.isArray(config.acpAgents)) return new Set();
  const liveAgentIds = new Set<string>(ACP_ERA_BUILTIN_AGENT_IDS);
  if (Array.isArray(config.customAgents)) {
    for (const declaration of config.customAgents) {
      if (isRecord(declaration) && typeof declaration.id === 'string') liveAgentIds.add(declaration.id);
    }
  }
  const retiredIds = new Set<string>();
  for (const declaration of config.acpAgents) {
    if (isRecord(declaration) && typeof declaration.id === 'string' && !liveAgentIds.has(declaration.id)) retiredIds.add(declaration.id);
  }
  return retiredIds;
}

function isSavedStudioOrAcpProject(project: unknown, retiredAcpAgentIds: ReadonlySet<string>): boolean {
  if (!isRecord(project)) return false;
  if (project.isStudioMain === true || project.driverKind === 'acp') return true;
  if (typeof project.agent === 'string' && retiredAcpAgentIds.has(project.agent)) return true;
  if (isRecord(project.parent) && Boolean(project.parent.box)) return true;
  return isRecord(project.branchOf);
}

const RETIRED_PROJECT_STUDIO_ACP_FIELDS = ['isStudioMain', 'studioRole', 'driverKind', 'acpMigrationFreshFallback', 'acpMigrationBlockedNoted'] as const;

function dropStudioAndAcpConfig(config: Record<string, unknown>): string | null {
  const retiredAcpAgentIds = retiredAcpAgentIdsOf(config);
  let droppedProjectCount = 0;
  let droppedAccountCount = 0;
  let strippedFieldCount = 0;
  if (Object.hasOwn(config, 'acpAgents')) {
    delete config.acpAgents;
    strippedFieldCount += 1;
  }
  if (Array.isArray(config.projects)) {
    const keptProjects: unknown[] = [];
    for (const project of config.projects) {
      if (isSavedStudioOrAcpProject(project, retiredAcpAgentIds)) {
        droppedProjectCount += 1;
        continue;
      }
      if (isRecord(project)) {
        for (const retiredField of RETIRED_PROJECT_STUDIO_ACP_FIELDS) {
          if (!Object.hasOwn(project, retiredField)) continue;
          delete project[retiredField];
          strippedFieldCount += 1;
        }
      }
      keptProjects.push(project);
    }
    if (droppedProjectCount > 0) config.projects = keptProjects;
  }
  if (Array.isArray(config.agentAccounts) && retiredAcpAgentIds.size > 0) {
    const keptAccounts = config.agentAccounts.filter((account) => !(isRecord(account) && typeof account.agent === 'string' && retiredAcpAgentIds.has(account.agent)));
    droppedAccountCount = config.agentAccounts.length - keptAccounts.length;
    if (droppedAccountCount > 0) config.agentAccounts = keptAccounts;
  }
  if (droppedProjectCount === 0 && droppedAccountCount === 0 && strippedFieldCount === 0) return null;
  const parts = [
    ...(droppedProjectCount > 0 ? [`removed ${droppedProjectCount} saved Studio/ACP session${droppedProjectCount === 1 ? '' : 's'}`] : []),
    ...(droppedAccountCount > 0 ? [`removed ${droppedAccountCount} ACP agent account${droppedAccountCount === 1 ? '' : 's'}`] : []),
    ...(strippedFieldCount > 0 ? [`cleared ${strippedFieldCount} Studio/ACP field${strippedFieldCount === 1 ? '' : 's'}`] : []),
  ];
  return `[config] ${parts.join(' and ')}: Studio and ACP have been removed.`;
}

interface PackOnDiskSummary {
  folder: string;
  name: string | null;
  agentCliIds: readonly string[];
}

interface CustomAgentsPackTarget {
  packsDir: string;
  packsOnDisk: readonly PackOnDiskSummary[];
  writePackManifest: (packDir: string, manifestText: string) => void;
  keepDeclarationsWithArgs: (declarationsText: string) => string;
}

const CUSTOM_AGENTS_PACK_NAME = 'custom-agents';

function freeCustomAgentsPackName(packsDir: string, packsOnDisk: readonly PackOnDiskSummary[]): string {
  const takenNames = new Set(packsOnDisk.flatMap(({ folder, name }) => [path.basename(folder), ...(name === null ? [] : [name])]));
  for (let suffix = 1; ; suffix += 1) {
    const packName = suffix === 1 ? CUSTOM_AGENTS_PACK_NAME : `${CUSTOM_AGENTS_PACK_NAME}-${suffix}`;
    if (!takenNames.has(packName) && !packsOnDisk.some(({ folder }) => folder === path.join(packsDir, packName))) return packName;
  }
}

function customAgentsManifestText(packName: string, declarations: readonly unknown[]): string {
  return `${JSON.stringify({ name: packName, version: 1, agentClis: declarations }, null, 2)}\n`;
}

function withoutArgs(declaration: unknown): unknown {
  if (!isRecord(declaration)) return declaration;
  const { args: _args, ...rest } = declaration;
  return rest;
}

function hasArgs(declaration: unknown): boolean {
  return isRecord(declaration) && Array.isArray(declaration.args) && declaration.args.length > 0;
}

function moveCustomAgentsToPack(config: Record<string, unknown>, target: CustomAgentsPackTarget): string | null {
  if (!Object.hasOwn(config, 'customAgents')) return null;
  const declarations = Array.isArray(config.customAgents) ? config.customAgents : [];
  if (declarations.length === 0) {
    delete config.customAgents;
    return '[config] Removed the empty customAgents list: a pack adds any agent now.';
  }
  const idsInOtherPacks = new Set(target.packsOnDisk.flatMap(({ agentCliIds }) => agentCliIds));
  const declaredId = (declaration: unknown) => (isRecord(declaration) && typeof declaration.id === 'string' ? declaration.id : null);
  const movable = declarations.map(withoutArgs).filter((declaration) => !idsInOtherPacks.has(declaredId(declaration) ?? ''));
  const skippedIds = declarations.map(declaredId).filter((id) => id !== null && idsInOtherPacks.has(id));
  const packName = freeCustomAgentsPackName(target.packsDir, target.packsOnDisk);
  const checked = PackAgentClis.safeParse(movable);
  if (movable.length > 0 && !checked.success) {
    console.warn(`[config] customAgents stay in config.json, unused, because a pack cannot hold them as they are (${checked.error.issues.map((issue) => issue.message).join('; ')}). Move them into a pack by hand.`);
    return null;
  }
  try {
    const argsNote = declarations.some(hasArgs) ? ` Their args are left out of the pack, which sessions can read; copy them back from ${target.keepDeclarationsWithArgs(JSON.stringify(declarations, null, 2))} before approving.` : '';
    if (movable.length > 0) target.writePackManifest(path.join(target.packsDir, packName), customAgentsManifestText(packName, movable));
    delete config.customAgents;
    const skippedNote = skippedIds.length > 0 ? ` Left out ${skippedIds.join(', ')}, which another pack already adds.` : '';
    if (movable.length === 0) return `[config] Removed customAgents: every entry is an agent another pack already adds.${argsNote}`;
    return `[config] Moved ${movable.length} customAgents entr${movable.length === 1 ? 'y' : 'ies'} into the pack ${packName}; approve it on the Packs tab to use them.${skippedNote}${argsNote}`;
  } catch (err) {
    console.warn(`[config] Could not move customAgents into the pack ${packName}, so they stay in config.json until the next start: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export { dropRetiredArena, dropRetiredOpenRouterSetup, moveCustomAgentsToPack, dropLegacyCodemapChecks, dropRetiredBenchmarks, dropRetiredCoderSessions, dropRetiredCoherence, dropRetiredCommunity, dropRetiredHintCards, dropRetiredHosts, dropRetiredIssues, dropRetiredSecretReferences, dropRetiredSessionChat, dropRetiredSettings, dropRetiredTeamReview, dropStudioAndAcpConfig, migrateVaultSettings, dropRetiredPlanReview, dropRetiredProjectFlags, dropRetiredUpdateChannel, dropRetiredWargamesSeats, moveLegacyBranchLinks, resolveBranchGc, resolveBranchGcAndWarn, retiredGuardrailKeysWarning, migrateGuardrailsUnreadablePaths, migrateRemoteEnabled, moveRenamedKeys, pointAccountsAtMovedFolders, renameEmailNamedAccounts };
