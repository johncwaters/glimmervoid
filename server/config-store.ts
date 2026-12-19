import fs from 'node:fs';
import path from 'node:path';
import { canonicalizePath } from '../shared/canonical-paths.ts';
import { watchFolderEntries, watchPath } from './path-watch.ts';
import { equalsIgnoringCaseOnWindows } from '../shared/paths.ts';
import { ENV_SECRET_BINDINGS, heldSecrets, nextStoredSecrets, readEnvSecrets, secretsHeldIn, stableConfigKey, withEnvSecrets, withoutEnvSecrets } from './core/config-secrets-core.ts';
import type { StoredSecrets } from './core/config-secrets-core.ts';
import { isTelemetryForcedOff } from './core/telemetry-core.ts';
import { RUNTIME_CONFIG_SCALAR_KEYS } from '../shared/contracts/index.ts';
import { vaultManagerOf } from '../shared/contracts/secrets.ts';
import { SECRET_PRESENCE_SUFFIX, pickSettingsBlock, settingsBlockSpecFor } from './core/settings-block-core.ts';
import { stageTextAtomic, writeJsonAtomicSync, writeTextAtomic, writeTextAtomicSync } from './json-file.ts';
import { FILE_WRITE_LOCK_RETRY_MS } from './file-write-lock.ts';
import type { HeldFileWriteLock } from './file-write-lock.ts';
import type { StagedTextWrite } from './json-file.ts';
import { errorLabel, errorMessage, isMissingFileError } from '../shared/text.ts';
import { isRecord } from '../shared/coerce.ts';
import { DEFAULT_TIMER_FNS } from '../shared/timer-deps.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../shared/timer-deps.ts';
import type { ProjectEntry, GlimmervoidConfig } from './config/config-types.ts';
import { DEFAULT_CONFIG, DEFAULT_CONFIG_BY_KEY } from './config/config-defaults.ts';
import type { DefaultConfig } from './config/config-defaults.ts';
import { resolveBranchGc, resolveBranchGcAndWarn, retiredGuardrailKeysWarning, migrateGuardrailsUnreadablePaths, dropRetiredUpdateChannel, dropRetiredBenchmarks, dropRetiredHintCards, dropRetiredIssues, dropRetiredHosts, dropRetiredCoderSessions, dropRetiredPlanReview, dropRetiredCoherence, dropRetiredCommunity, dropRetiredSecretReferences, dropRetiredSessionChat, migrateVaultSettings, migrateRemoteEnabled, dropLegacyCodemapChecks, moveCustomAgentsToPack, pointAccountsAtMovedFolders, renameEmailNamedAccounts } from './config/config-migrations.ts';
import { PACKS_DIR_NAME } from './packs/pack-files.ts';
import { PACK_FILE_NAME } from '../shared/contracts/pack.ts';
import { ABORT_CONFIG_SAVE, CONFIG_FILE_MODE, CONFIG_KEPT_CHANGING_WARNING, CONFIG_SAVE_ATTEMPTS, CONFIG_WRITE_LOCK_ATTEMPTS, takeConfigWriteLock, glimmervoidHomeDir, resolveConfigPath, generateProjectId, validateConfig, normalizeConfigFile, writeBackupContent, removeRetiredBackups, readStoredSecrets, writeStoredSecrets, loadConfigFile, saveConfigFileOnce, isSuspectedExternalWipe, invalidConfigWarning, suspectedWipeWarning, warnSuspectedWipe, ensureProjectIds } from './config/config-file.ts';
import type { LoadedConfig, FailedConfigLoad } from './config/config-file.ts';
import { configSecretsPath } from './secrets/core/secret-files-core.ts';
import { configBackupPathOf, glimmervoidStatePath, glimmervoidStateRootOf } from './glimmervoid-state.ts';

const CONFIG_RELOAD_DEBOUNCE_MS = 500;
const MAX_RECENT_SELF_WRITES = 8;
const CONFIG_CHANGED_DURING_SAVE = Symbol('config changed during save');
const CONFIG_START_LOCK_ATTEMPTS = 100;
const CONFIG_LOCK_HELD_WARNING = '[config] Another Glimmervoid process is saving config.json - nothing was written';

function secretSourcesOf(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(readEnvSecrets(env).map((secret) => [
    `${secret.blockName}.${secret.secretKey}`, secret.environmentVariable,
  ]));
}

function storedSecretsAtBoot(configPath: string): StoredSecrets {
  try {
    return readStoredSecrets(configPath);
  } catch (err) {
    console.error(`[config] ${errorMessage(err)}. Fix it, or delete it and enter the tokens again in Settings, then restart Glimmervoid.`);
    process.exit(1);
  }
}

function writeCustomAgentsPack(packDir: string, manifestText: string): void {
  fs.mkdirSync(packDir, { recursive: true });
  writeTextAtomicSync(path.join(packDir, 'pack.json'), manifestText);
}

function keepCustomAgentsWithArgs(declarationsText: string): string {
  const keptPath = path.join(glimmervoidHomeDir(), 'custom-agents-with-args.json');
  writeTextAtomicSync(keptPath, `${declarationsText}\n`, { mode: CONFIG_FILE_MODE, enforceMode: true });
  return keptPath;
}

function packManifestSummary(packDir: string): { folder: string; name: string | null; agentCliIds: string[] } {
  try {
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(packDir, PACK_FILE_NAME), 'utf8'));
    if (!isRecord(manifest)) return { folder: packDir, name: null, agentCliIds: [] };
    const agentClis = Array.isArray(manifest.agentClis) ? manifest.agentClis : [];
    return {
      folder: packDir,
      name: typeof manifest.name === 'string' ? manifest.name : null,
      agentCliIds: agentClis.flatMap((agentCli) => (isRecord(agentCli) && typeof agentCli.id === 'string' ? [agentCli.id] : [])),
    };
  } catch {
    return { folder: packDir, name: null, agentCliIds: [] };
  }
}

function packsOnDiskUnder(packsDir: string): ReturnType<typeof packManifestSummary>[] {
  if (!fs.existsSync(packsDir)) return [];
  return fs.readdirSync(packsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => packManifestSummary(path.join(packsDir, entry.name)));
}

function createConfigStore({
  settingsDefaults, readTelemetryInstallId,
  setTimeoutFn = DEFAULT_TIMER_FNS.setTimeoutFn, clearTimeoutFn = DEFAULT_TIMER_FNS.clearTimeoutFn,
}: {
  settingsDefaults?: Partial<DefaultConfig>;
  readTelemetryInstallId?: () => string | null;
  setTimeoutFn?: SetTimeoutFn;
  clearTimeoutFn?: ClearTimeoutFn;
} = {}) {
  const configPath = resolveConfigPath();
  const effectiveDefaults: Record<string, unknown> = { ...DEFAULT_CONFIG, ...(settingsDefaults || {}) };

  const launchDefaultKeys = new Set(Object.keys(settingsDefaults || {}));

  const envSecrets = readEnvSecrets(process.env);
  let storedSecrets = storedSecretsAtBoot(configPath);

  function withHeldSecrets(fileConfig: GlimmervoidConfig): GlimmervoidConfig {
    return withEnvSecrets(fileConfig, heldSecrets({ ...storedSecrets, ...secretsHeldIn(fileConfig) }, envSecrets));
  }

  function storeSecretsOf(effectiveConfig: GlimmervoidConfig, secretsInConfigFile: StoredSecrets): string | null {
    const nextSecrets = nextStoredSecrets({ ...storedSecrets, ...secretsInConfigFile }, effectiveConfig, envSecrets);
    if (stableConfigKey(nextSecrets) === stableConfigKey(storedSecrets)) return null;
    try {
      writeStoredSecrets(configPath, nextSecrets);
    } catch (err) {
      return `${configSecretsPath(configPath)} could not be written (${errorLabel(err)}), so config.json was left as it is`;
    }
    storedSecrets = nextSecrets;
    return null;
  }

  function fileConfigOf(effectiveConfig: GlimmervoidConfig): GlimmervoidConfig {
    return withoutEnvSecrets(effectiveConfig, ENV_SECRET_BINDINGS);
  }

  function backupContentOf(fileContent: string, fileConfig: GlimmervoidConfig): string {
    if (Object.keys(secretsHeldIn(fileConfig)).length === 0) return fileContent;
    return JSON.stringify(fileConfigOf(fileConfig), null, 2);
  }

  function removeSecretsFromBackup(): void {
    const backupPath = configBackupPathOf(configPath);
    try {
      const backedUp: unknown = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      if (!isRecord(backedUp) || Object.keys(secretsHeldIn(backedUp)).length === 0) return;
      writeBackupContent(backupPath, JSON.stringify(withoutEnvSecrets(backedUp, ENV_SECRET_BINDINGS), null, 2));
    } catch (err) {
      if (isMissingFileError(err) || err instanceof SyntaxError) return;
      console.warn(`[config] Could not check ${backupPath} for secrets:`, errorLabel(err));
    }
  }

  function writeConfigFileAtBoot(effectiveConfig: GlimmervoidConfig, secretsInConfigFile: StoredSecrets, canWriteConfigFile: boolean): void {
    if (!canWriteConfigFile) throw new Error('another Glimmervoid process kept config.json locked, so this start left it as it is; the next start tries again');
    const storeFailure = storeSecretsOf(effectiveConfig, secretsInConfigFile);
    if (storeFailure !== null) throw new Error(storeFailure);
    writeJsonAtomicSync(configPath, fileConfigOf(effectiveConfig), { mode: CONFIG_FILE_MODE });
  }

  function tidyConfigAtStart(canWriteConfigFile: boolean): { config: GlimmervoidConfig; retiredWargamesMatchFolders: string[] } {
    const loadedConfig = loadConfigFile(configPath, { envSecrets: [] });
    const secretsInConfigFile = secretsHeldIn(loadedConfig.config);
    const secretKeysInConfigFile = Object.keys(secretsInConfigFile);
    const config = withHeldSecrets(loadedConfig.config);
    removeRetiredBackups(configPath);
    if (secretKeysInConfigFile.length > 0) {
      try {
        writeConfigFileAtBoot(config, secretsInConfigFile, canWriteConfigFile);
        console.log(`[config] Moved ${secretKeysInConfigFile.join(', ')} out of config.json into ${configSecretsPath(configPath)}`);
      } catch (err) {
        console.warn('[config] Could not move secrets out of config.json:', errorMessage(err));
      }
    }
    removeSecretsFromBackup();
    config.repoRoots = config.repoRoots || [];
    config.branchGc = resolveBranchGcAndWarn(config.branchGc);
    const retiredGuardrailKeys = retiredGuardrailKeysWarning(config);
    if (retiredGuardrailKeys !== null) console.warn(retiredGuardrailKeys);
    const configMigrations = [...loadedConfig.renamedKeyMessages, migrateGuardrailsUnreadablePaths(config), dropRetiredUpdateChannel(config), dropRetiredBenchmarks(config), dropRetiredHintCards(config), dropRetiredPlanReview(config), dropRetiredCoherence(config), dropRetiredCommunity(config), dropRetiredIssues(config), dropRetiredHosts(config), dropRetiredCoderSessions(config), dropRetiredSecretReferences(config), dropRetiredSessionChat(config), migrateVaultSettings(config), migrateRemoteEnabled(config), dropLegacyCodemapChecks(config), renameEmailNamedAccounts(config), moveCustomAgentsToPack(config, { packsDir: path.join(glimmervoidHomeDir(), PACKS_DIR_NAME), packsOnDisk: packsOnDiskUnder(path.join(glimmervoidHomeDir(), PACKS_DIR_NAME)), writePackManifest: writeCustomAgentsPack, keepDeclarationsWithArgs: keepCustomAgentsWithArgs }), pointAccountsAtMovedFolders(config, { movedFrom: path.join(path.dirname(configPath), 'agent-accounts'), movedTo: glimmervoidStatePath('agent-accounts', glimmervoidStateRootOf({ configPath, glimmervoidHome: glimmervoidHomeDir() })), folderExists: fs.existsSync })].filter((migration) => migration !== null);
    if (configMigrations.length > 0) {
      try {
        writeConfigFileAtBoot(config, secretsInConfigFile, canWriteConfigFile);
        for (const migration of configMigrations) console.log(migration);
      } catch (err) {
        console.warn('[config] Failed to persist the config migrations:', errorMessage(err));
      }
    }
    if (Array.isArray(config.projects) && ensureProjectIds(config.projects)) {
      try {
        writeConfigFileAtBoot(config, secretsInConfigFile, canWriteConfigFile);
        console.log('[config] Auto-assigned IDs to projects missing them');
      } catch (err) {
        console.warn('[config] Failed to persist auto-assigned project IDs:', errorMessage(err));
      }
    }
    return { config, retiredWargamesMatchFolders: loadedConfig.retiredWargamesMatchFolders };
  }

  function readAndTidyConfigAtStart(): { config: GlimmervoidConfig; retiredWargamesMatchFolders: string[]; contentOnDiskAfterStart: string } {
    const startupLock = takeConfigWriteLock(configPath, CONFIG_START_LOCK_ATTEMPTS);
    try {
      const tidiedConfig = tidyConfigAtStart(startupLock !== null);
      return { ...tidiedConfig, contentOnDiskAfterStart: fs.readFileSync(configPath, 'utf8') };
    } finally {
      startupLock?.release();
    }
  }

  const { config, retiredWargamesMatchFolders, contentOnDiskAfterStart } = readAndTidyConfigAtStart();

  let _lastWrittenContent: string | null = null;
  let _lastAppliedContent: string | null = contentOnDiskAfterStart;
  let synchronousWriteRevision = 0;
  let selfWriteRevision = 0;
  const recentSelfWrites: { revision: number; content: string }[] = [];
  let pendingSaves: Promise<unknown> = Promise.resolve();

  let lastSaveFailureReason: string | null = null;

  function refuseSave(warning: string, operatorReason = warning.replace(/^\[config\] /, '')): null {
    console.warn(warning);
    lastSaveFailureReason = operatorReason;
    return null;
  }

  function prepareSave(freshConfig: GlimmervoidConfig, mutatorFn: (config: GlimmervoidConfig) => unknown): GlimmervoidConfig | null {
    const freshValidation = validateConfig(freshConfig);
    if (!freshValidation.ok) return refuseSave(invalidConfigWarning('save config.json', freshValidation));
    if (isSuspectedExternalWipe(freshConfig, config)) return refuseSave(suspectedWipeWarning('save config.json'));
    if (mutatorFn(freshConfig) === ABORT_CONFIG_SAVE) return null;
    const effectiveConfig = withEnvSecrets(freshConfig, envSecrets);
    const mutatedValidation = validateConfig(effectiveConfig);
    if (!mutatedValidation.ok) return refuseSave(invalidConfigWarning('save config.json', mutatedValidation));
    return mutatedValidation.config;
  }

  function contentKnownOnDisk(): string | null {
    return _lastWrittenContent ?? _lastAppliedContent;
  }

  function recordSelfWrite(content: string): void {
    selfWriteRevision++;
    recentSelfWrites.push({ revision: selfWriteRevision, content });
    if (recentSelfWrites.length > MAX_RECENT_SELF_WRITES) recentSelfWrites.shift();
  }

  function isSelfWriteOvertakenSince(revisionAtRead: number, content: string): boolean {
    if (selfWriteRevision === revisionAtRead) return false;
    return recentSelfWrites.some((selfWrite) => selfWrite.revision >= revisionAtRead && selfWrite.content === content);
  }

  function configFileChangedSince(contentAtRead: string): boolean {
    return fs.readFileSync(configPath, 'utf8') !== contentAtRead;
  }

  function isSameFileVersion(versionAtRead: fs.BigIntStats, versionNow: fs.BigIntStats): boolean {
    return versionAtRead.ino === versionNow.ino && versionAtRead.size === versionNow.size && versionAtRead.mtimeNs === versionNow.mtimeNs && versionAtRead.ctimeNs === versionNow.ctimeNs;
  }

  function commitIfUnchangedSinceRead(staged: StagedTextWrite, versionAtRead: fs.BigIntStats, lock: HeldFileWriteLock, storeSecrets: () => string | null): string | null | typeof CONFIG_CHANGED_DURING_SAVE {
    try {
      if (!isSameFileVersion(versionAtRead, fs.statSync(configPath, { bigint: true }))) return CONFIG_CHANGED_DURING_SAVE;
      const storeFailure = storeSecrets();
      if (storeFailure === null) staged.commit();
      return storeFailure;
    } finally {
      lock.release();
    }
  }

  function save(mutatorFn: (config: GlimmervoidConfig) => unknown): GlimmervoidConfig | null {
    for (let attempt = 1; attempt <= CONFIG_SAVE_ATTEMPTS; attempt += 1) {
      const outcome = attemptSave(mutatorFn);
      if (outcome !== CONFIG_CHANGED_DURING_SAVE) return outcome;
    }
    return refuseSave(CONFIG_KEPT_CHANGING_WARNING);
  }

  function attemptSave(mutatorFn: (config: GlimmervoidConfig) => unknown): GlimmervoidConfig | null | typeof CONFIG_CHANGED_DURING_SAVE {
    lastSaveFailureReason = null;
    let loaded: LoadedConfig | FailedConfigLoad;
    try {
      loaded = loadConfigFile(configPath, { exitOnError: false, envSecrets: [] });
    } catch (err) {
      return refuseSave(`[config] Failed to read config.json for save: ${errorLabel(err)}`);
    }
    if ('error' in loaded) return refuseSave(loaded.message, `${configPath} could not be read as a config file. Fix it, or restore from ${configBackupPathOf(configPath)}, then save again.`);
    const secretsInConfigFile = secretsHeldIn(loaded.config);
    const freshConfig = withHeldSecrets(loaded.config);
    const freshContent = loaded.loadedContent;
    const effectiveConfig = prepareSave(freshConfig, mutatorFn);
    if (!effectiveConfig) return null;
    try {
      const nextContent = JSON.stringify(fileConfigOf(effectiveConfig), null, 2);
      if (freshContent !== nextContent) writeBackupContent(configBackupPathOf(configPath), backupContentOf(freshContent, loaded.config));

      const isFoldingInAnOutsideEdit = freshContent !== contentKnownOnDisk();
      const lock = takeConfigWriteLock(configPath, CONFIG_WRITE_LOCK_ATTEMPTS);
      if (lock === null) return refuseSave(CONFIG_LOCK_HELD_WARNING);
      try {
        if (configFileChangedSince(freshContent)) return CONFIG_CHANGED_DURING_SAVE;
        const storeFailure = storeSecretsOf(effectiveConfig, secretsInConfigFile);
        if (storeFailure !== null) return refuseSave(`[config] ${storeFailure}`);
        writeTextAtomicSync(configPath, nextContent, { mode: CONFIG_FILE_MODE });
      } finally {
        lock.release();
      }
      _lastWrittenContent = isFoldingInAnOutsideEdit ? null : nextContent;
      _lastAppliedContent = null;
      if (!isFoldingInAnOutsideEdit) recordSelfWrite(nextContent);
      synchronousWriteRevision++;
    } catch (err) {
      return refuseSave(`[config] Failed to write config.json: ${errorLabel(err)}`);
    }
    return effectiveConfig;
  }

  function saveAsync(mutatorFn: (config: GlimmervoidConfig) => unknown): Promise<GlimmervoidConfig | null> {
    const scheduledSave = pendingSaves.then(async () => {
      for (let attempt = 1; attempt <= CONFIG_SAVE_ATTEMPTS; attempt += 1) {
        const revision = synchronousWriteRevision;
        try {
          const versionAtRead = await fs.promises.stat(configPath, { bigint: true });
          const freshContent = await fs.promises.readFile(configPath, 'utf8');
          if (revision !== synchronousWriteRevision) continue;
          const fileConfig = normalizeConfigFile(JSON.parse(freshContent));
          const secretsInConfigFile = secretsHeldIn(fileConfig);
          const freshConfig = withHeldSecrets(fileConfig);
          const effectiveConfig = prepareSave(freshConfig, mutatorFn);
          if (!effectiveConfig) return null;
          const nextContent = JSON.stringify(fileConfigOf(effectiveConfig), null, 2);
          if (freshContent !== nextContent) {
            try {
              await writeTextAtomic(configBackupPathOf(configPath), backupContentOf(freshContent, fileConfig), { mode: CONFIG_FILE_MODE, enforceMode: process.platform !== 'win32' });
            } catch (error) {
              console.warn(`[config] Failed to write backup ${configBackupPathOf(configPath)}:`, errorLabel(error));
            }
          }
          const staged = await stageTextAtomic(configPath, nextContent, { mode: CONFIG_FILE_MODE });
          if (revision !== synchronousWriteRevision) {
            await staged.discard();
            continue;
          }
          const lock = takeConfigWriteLock(configPath, 1);
          if (lock === null) {
            await staged.discard();
            if (attempt === CONFIG_SAVE_ATTEMPTS) return refuseSave(CONFIG_LOCK_HELD_WARNING);
            await new Promise<void>((resolve) => setTimeoutFn(() => resolve(), FILE_WRITE_LOCK_RETRY_MS));
            continue;
          }
          const commitFailure = commitIfUnchangedSinceRead(staged, versionAtRead, lock, () => storeSecretsOf(effectiveConfig, secretsInConfigFile));
          if (commitFailure !== null) await staged.discard();
          if (commitFailure === CONFIG_CHANGED_DURING_SAVE) continue;
          if (commitFailure !== null) return refuseSave(`[config] ${commitFailure}`);
          const isFoldingInAnOutsideEdit = freshContent !== contentKnownOnDisk();
          _lastWrittenContent = isFoldingInAnOutsideEdit ? null : nextContent;
          if (!isFoldingInAnOutsideEdit) recordSelfWrite(nextContent);
          _lastAppliedContent = null;
          return effectiveConfig;
        } catch (error) {
          console.warn('[config] Failed to save config.json asynchronously:', errorMessage(error));
          return null;
        }
      }
      return refuseSave(CONFIG_KEPT_CHANGING_WARNING);
    });
    pendingSaves = scheduledSave;
    return scheduledSave;
  }

  const warnedTooDeepPaths = new Set<string>();

  function pickBlock(blockName: string, stored: unknown): Record<string, unknown> | null {
    const tooDeepPaths: string[] = [];
    const picked = pickSettingsBlock(stored, settingsBlockSpecFor(blockName), tooDeepPaths);
    for (const tooDeepPath of tooDeepPaths) {
      if (warnedTooDeepPaths.has(tooDeepPath)) continue;
      warnedTooDeepPaths.add(tooDeepPath);
      console.warn(`[config] ${tooDeepPath} is nested too deeply to send to the dashboard, so Settings leaves it out; config.json keeps it as it is.`);
    }
    return picked;
  }

  function getSettings() {
    return {
      port: config.port,
      debugMode: config.debugMode ?? effectiveDefaults.debugMode,
      linkPreviews: config.linkPreviews ?? effectiveDefaults.linkPreviews,
      dictationEngine: config.dictationEngine ?? DEFAULT_CONFIG.dictationEngine,
      dictationWhisperModel: config.dictationWhisperModel ?? DEFAULT_CONFIG.dictationWhisperModel,
      viewTabOrder: config.viewTabOrder ?? DEFAULT_CONFIG.viewTabOrder,
      viewKeys: config.viewKeys ?? DEFAULT_CONFIG.viewKeys,
      phoneViewKeys: config.phoneViewKeys ?? DEFAULT_CONFIG.phoneViewKeys,
      operatorTimezone: config.operatorTimezone ?? DEFAULT_CONFIG.operatorTimezone,
      sessionOrder: config.sessionOrder ?? DEFAULT_CONFIG.sessionOrder,
      hiddenAgents: config.hiddenAgents ?? DEFAULT_CONFIG.hiddenAgents,
      splitBoards: config.splitBoards ?? DEFAULT_CONFIG.splitBoards,
      splitShells: config.splitShells ?? DEFAULT_CONFIG.splitShells,
      telemetry: pickBlock('telemetry', { ...DEFAULT_CONFIG.telemetry, ...config.telemetry }),
      vault: pickBlock('vault', { ...DEFAULT_CONFIG.vault, ...config.vault, manager: vaultManagerOf(config.vault) }),
      telemetryForcedOff: isTelemetryForcedOff(process.env),
      telemetryInstallId: readTelemetryInstallId?.() ?? null,
      saneYolo: config.saneYolo ?? effectiveDefaults.saneYolo,
      saneYoloUnreadablePaths: config.saneYoloUnreadablePaths ?? DEFAULT_CONFIG.saneYoloUnreadablePaths,
      sandboxAllowedHosts: config.sandboxAllowedHosts ?? DEFAULT_CONFIG.sandboxAllowedHosts,
      sandboxWeakerNetworkIsolation: config.sandboxWeakerNetworkIsolation ?? DEFAULT_CONFIG.sandboxWeakerNetworkIsolation,
      checkForUpdates: config.checkForUpdates ?? effectiveDefaults.checkForUpdates,
      autoResume: config.autoResume ?? effectiveDefaults.autoResume,
      spawnedSessionsMax: config.spawnedSessionsMax ?? DEFAULT_CONFIG.spawnedSessionsMax,
      skipPermissionsByDefault: config.skipPermissionsByDefault ?? effectiveDefaults.skipPermissionsByDefault,
      worktree: pickBlock('worktree', { ...DEFAULT_CONFIG.worktree, ...config.worktree }),
      repoRoots: config.repoRoots,
      repositoryRootCaseInsensitive: equalsIgnoringCaseOnWindows('root', 'ROOT'),

      taskTitle: pickBlock('taskTitle', config.taskTitle ?? DEFAULT_CONFIG.taskTitle),
      branchGc: pickBlock('branchGc', config.branchGc),
      github: pickBlock('github', config.github),
      workflows: config.workflows ?? null,

      posthog: pickBlock('posthog', config.posthog),
      secretSources: secretSourcesOf(process.env),

      usage: pickBlock('usage', config.usage),
      telegram: pickBlock('telegram', config.telegram),
      loopGuard: pickBlock('loopGuard', config.loopGuard),
      slack: pickBlock('slack', config.slack),
      sessionReview: pickBlock('sessionReview', config.sessionReview),
      planGate: pickBlock('planGate', config.planGate),
      agentRules: pickBlock('agentRules', config.agentRules),
      reactions: pickBlock('reactions', config.reactions),
    };
  }

  function isUnchosenLaunchDefault(target: Record<string, unknown>, key: string, value: unknown): boolean {
    if (!launchDefaultKeys.has(key)) return false;
    if (key in target) return false;
    return value === effectiveDefaults[key];
  }

  function applyHandEditedBlocks(newConfig: Partial<GlimmervoidConfig>): void {
    if (newConfig.reactions == null) delete config.reactions;
    if (newConfig.reactions != null) config.reactions = newConfig.reactions;
    if (newConfig.verification == null) delete config.verification;
    if (newConfig.verification != null) config.verification = newConfig.verification;
  }

  function applySettings(newConfig: Partial<GlimmervoidConfig>): void {
    for (const key of RUNTIME_CONFIG_SCALAR_KEYS) {
      if (newConfig[key] == null) {
        delete config[key];
        continue;
      }
      let nextValue = newConfig[key];
      if (typeof DEFAULT_CONFIG_BY_KEY[key] === 'boolean') nextValue = !!nextValue;
      if (typeof DEFAULT_CONFIG_BY_KEY[key] === 'string') nextValue = String(nextValue);
      if (typeof nextValue === 'boolean' && isUnchosenLaunchDefault(config, key, nextValue)) continue;
      config[key] = nextValue;
    }
    config.repoRoots = newConfig.repoRoots || [];

    if (newConfig.worktree == null) delete config.worktree;
    if (newConfig.worktree != null) config.worktree = newConfig.worktree;
    if (newConfig.taskTitle != null) config.taskTitle = newConfig.taskTitle;
    if (newConfig.branchGc != null) config.branchGc = resolveBranchGc(newConfig.branchGc);
    if (newConfig.github != null) config.github = newConfig.github;
    if (newConfig.lanes == null) delete config.lanes;
    if (newConfig.lanes != null) config.lanes = newConfig.lanes;
    if (newConfig.issues != null) config.issues = newConfig.issues;
    if (newConfig.posthog != null) config.posthog = newConfig.posthog;
    if (newConfig.usage != null) config.usage = newConfig.usage;
    if (newConfig.telegram == null) delete config.telegram;
    if (newConfig.telegram != null) config.telegram = newConfig.telegram;
    if (newConfig.telemetry != null) config.telemetry = newConfig.telemetry;
    if (newConfig.vault != null) config.vault = { ...config.vault, ...newConfig.vault };
    if (newConfig.slack == null) delete config.slack;
    if (newConfig.slack != null) config.slack = newConfig.slack;
    if (newConfig.sessionReview == null) delete config.sessionReview;
    if (newConfig.sessionReview != null) config.sessionReview = newConfig.sessionReview;
    if (newConfig.planGate == null) delete config.planGate;
    if (newConfig.planGate != null) config.planGate = newConfig.planGate;
    if (newConfig.agentRules == null) delete config.agentRules;
    if (newConfig.agentRules != null) config.agentRules = newConfig.agentRules;
    applyHandEditedBlocks(newConfig);
    if (newConfig.loopGuard == null) delete config.loopGuard;
    if (newConfig.loopGuard != null) config.loopGuard = newConfig.loopGuard;
    if (newConfig.workflows == null) delete config.workflows;
    if (newConfig.workflows != null) config.workflows = newConfig.workflows;
    if (newConfig.coder == null) delete config.coder;
    if (newConfig.coder != null) config.coder = newConfig.coder;
    if (newConfig.secrets == null) delete config.secrets;
    if (newConfig.secrets != null) config.secrets = newConfig.secrets;
    if (newConfig.agentAccounts == null) delete config.agentAccounts;
    if (newConfig.agentAccounts != null) config.agentAccounts = newConfig.agentAccounts;
    if (newConfig.agentAccountDefaults == null) delete config.agentAccountDefaults;
    if (newConfig.agentAccountDefaults != null) config.agentAccountDefaults = newConfig.agentAccountDefaults;
    if (newConfig.agentLocalAccountLabels == null) delete config.agentLocalAccountLabels;
    if (newConfig.agentLocalAccountLabels != null) config.agentLocalAccountLabels = newConfig.agentLocalAccountLabels;
    if (newConfig.laneAccounts == null) delete config.laneAccounts;
    if (newConfig.laneAccounts != null) config.laneAccounts = newConfig.laneAccounts;

    if (Array.isArray(newConfig.hooks)) config.hooks = newConfig.hooks;
    if (!Array.isArray(newConfig.hooks)) delete config.hooks;
    if (newConfig.port != null && newConfig.port !== config.port) {
      console.log(`[settings] Port changed to ${newConfig.port} - restart required to take effect`);
    }
  }

  function watchForChanges(callback: (config: GlimmervoidConfig) => void, { reloadDebounceMs = CONFIG_RELOAD_DEBOUNCE_MS }: { reloadDebounceMs?: number } = {}): () => void {
    let reloadTimer: TimerHandle | null = null;

    function handleConfigChange(err: NodeJS.ErrnoException | null, data: string): void {
      if (err) {
        console.warn('[config] Failed to read config.json:', err.code);
        return;
      }

      if (_lastWrittenContent !== null && data === _lastWrittenContent) return;
      if (_lastAppliedContent !== null && data === _lastAppliedContent) return;
      let newConfig: GlimmervoidConfig;
      try {
        newConfig = withHeldSecrets(normalizeConfigFile(JSON.parse(data)));
      } catch (parseErr) {
        console.warn('[config] Invalid config.json:', errorMessage(parseErr));
        return;
      }
      newConfig.branchGc = resolveBranchGcAndWarn(newConfig.branchGc);
      if (isSuspectedExternalWipe(newConfig, config)) {
        warnSuspectedWipe('reload config.json');
        return;
      }
      _lastAppliedContent = data;

      _lastWrittenContent = null;
      applyHandEditedBlocks(newConfig);
      callback(newConfig);
      console.log('[config] Reloaded config.json');
    }

    const canonicalConfigPath = canonicalizePath(configPath);
    const configFileName = path.basename(canonicalConfigPath);
    function scheduleReload(): void {
      if (reloadTimer) clearTimeoutFn(reloadTimer);
      reloadTimer = setTimeoutFn(() => {
        const selfWriteRevisionAtRead = selfWriteRevision;
        fs.readFile(configPath, 'utf8', (err, data) => {
          if (!err && isSelfWriteOvertakenSince(selfWriteRevisionAtRead, data)) return;
          handleConfigChange(err, data);
        });
      }, reloadDebounceMs);
    }
    let stopWatchingConfig: () => void = () => {};
    let isStopped = false;
    function followConfigPath(): void {
      stopWatchingConfig();
      if (isStopped) return;
      stopWatchingConfig = watchPath(canonicalConfigPath, scheduleReload, { debounceMs: 0, onUnwatchable: (target, reason) => console.warn(`[config] Failed to watch ${target}: ${reason}`) });
    }
    stopWatchingConfig = watchFolderEntries(path.dirname(canonicalConfigPath), (changedName) => {
      if (changedName === null || equalsIgnoringCaseOnWindows(path.basename(changedName), configFileName)) scheduleReload();
    }, {
      onGone: () => { followConfigPath(); scheduleReload(); },
      onUnwatchable: () => queueMicrotask(followConfigPath),
    });
    console.log('[config] Watching config.json for changes');
    return function stop(): void {
      isStopped = true;
      if (reloadTimer) clearTimeoutFn(reloadTimer);
      stopWatchingConfig();
    };
  }

  return {
    config,
    configPath,
    retiredWargamesMatchFolders,
    secretsFileKeys: () => Object.keys(storedSecrets),
    save,
    saveAsync,
    lastSaveFailureReason: () => lastSaveFailureReason,
    idle: () => pendingSaves,
    getSettings,
    applySettings,
    isUnchosenLaunchDefault,
    watchForChanges,
    DEFAULT_CONFIG,
  };
}

type ConfigStore = ReturnType<typeof createConfigStore>;

export { createConfigStore, resolveConfigPath, glimmervoidHomeDir, generateProjectId, ensureProjectIds, validateConfig, loadConfigFile, saveConfigFileOnce, ABORT_CONFIG_SAVE, DEFAULT_CONFIG, CONFIG_FILE_MODE, SECRET_PRESENCE_SUFFIX };
export type { ConfigStore, DefaultConfig, GlimmervoidConfig, ProjectEntry };
