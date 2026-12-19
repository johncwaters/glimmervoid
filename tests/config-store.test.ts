import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { BrowserConfig } from '../shared/contracts/config.ts';
import { takeConfigWriteLock } from '../server/config/config-file.ts';

import {
  createConfigStore, ensureProjectIds, glimmervoidHomeDir, validateConfig, loadConfigFile, DEFAULT_CONFIG,
  ABORT_CONFIG_SAVE, CONFIG_FILE_MODE, SECRET_PRESENCE_SUFFIX, saveConfigFileOnce,
} from '../server/config-store.ts';
import type { ConfigStore, DefaultConfig, GlimmervoidConfig } from '../server/config-store.ts';
import { ENV_SECRET_BINDINGS } from '../server/core/config-secrets-core.ts';
import { configBackupPathOf, glimmervoidStatePath, prepareConfigFolder } from '../server/glimmervoid-state.ts';
import { settingsBlockSpecFor } from '../server/core/settings-block-core.ts';
import { readPackDir } from '../server/packs/pack-files.ts';
import { SETTINGS_REGISTRY } from '../shared/settings/registry.ts';
import { settingsOf } from '../shared/settings/registry-core.ts';
import { SECRET_PRESENCE_SUFFIX as CLIENT_SECRET_PRESENCE_SUFFIX } from '../public/settings/settings-view-core.ts';
import { manualTimers } from './helpers/manual-timers.ts';
import { waitForFsWatchToArm } from './helpers/wait-for.ts';

type ConfigFileContent = Record<string, unknown>;
type StoreOptions = { settingsDefaults?: Partial<DefaultConfig> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function block(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('the settings projection carries no block here');
  return value;
}

function settingsBlockObjectOf(schema: z.core.$ZodType): z.ZodObject | null {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return settingsBlockObjectOf(schema.unwrap());
  return schema instanceof z.ZodObject ? schema : null;
}

function readJson(filePath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return block(parsed);
}

function writeTmpConfig(cfg: ConfigFileContent): { dir: string; p: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-cfgstore-'));
  const p = path.join(dir, 'config.json');
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2), 'utf8');
  return { dir, p };
}

function richConfig(overrides: ConfigFileContent = {}): ConfigFileContent {
  return {
    port: 4123,
    debugMode: false,
    linkPreviews: true,
    repoRoots: ['/repo'],
    worktreeShare: ['node_modules'],
    remote: { port: 4124 },
    projects: [{ id: 'p1', name: 'proj', path: '/repo/proj' }],
    ...overrides,
  };
}

const SECRET_ENV_VARIABLE_NAMES = ENV_SECRET_BINDINGS.map((binding) => binding.environmentVariable);

function withSecretEnv<T>(values: Record<string, string>, fn: () => T): T {
  const previous = new Map(SECRET_ENV_VARIABLE_NAMES.map((name) => [name, process.env[name]]));
  for (const name of SECRET_ENV_VARIABLE_NAMES) delete process.env[name];
  for (const [name, value] of Object.entries(values)) process.env[name] = value;
  try {
    return fn();
  } finally {
    for (const name of SECRET_ENV_VARIABLE_NAMES) {
      const restored = previous.get(name);
      delete process.env[name];
      if (restored != null) process.env[name] = restored;
    }
  }
}

function withStore<T>(
  cfg: ConfigFileContent,
  fn: (store: ConfigStore, configPath: string) => T,
  storeOpts?: StoreOptions,
): T {
  const { dir, p } = writeTmpConfig(cfg);
  const prev = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = p;
  try {
    return fn(createConfigStore(storeOpts), p);
  } finally {
    if (prev == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prev != null) process.env.GLIMMERVOID_CONFIG = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('ensureProjectIds assigns ids only where missing and reports change', () => {
  const projects = [{ name: 'a', path: 'C:/a' }, { id: 'keep-me', name: 'b', path: 'C:/b' }];
  assert.equal(ensureProjectIds(projects), true, 'changed: one project lacked an id');
  assert.ok(projects[0].id, 'missing id assigned');
  assert.equal(projects[1].id, 'keep-me', 'existing id untouched');
  assert.equal(ensureProjectIds(projects), false, 'second pass is a no-op');
});

test('validateConfig accepts lenient partial configs and unknown keys, inside settings blocks too', () => {
  assert.deepEqual(validateConfig({ projects: [], custom: { any: true } }), {
    ok: true,
    config: { projects: [], custom: { any: true } },
  });
  const lenient = {
    projects: [{ path: '/repo' }],
    port: 65535,
    debugMode: true,
    linkPreviews: false,
    worktree: { integrationBranch: 'develop', share: ['node_modules'], laterKey: 1 },
    taskTitle: { laterKey: 1, refiner: { enabled: true, laterKey: 1 } },
    loopGuard: { onStuck: 'flag', laterKey: 1 },
    github: { teams: ['org/team'], laterKey: 1 },
    lanes: { fetchDomains: ['docs.example.com'], laterKey: 1 },
    repoRoots: ['/repo'],
    remote: {},
    unknownKey: 123,
  };
  assert.deepEqual(validateConfig(lenient), { ok: true, config: lenient });
  const settingsBlockKeys = Object.entries(BrowserConfig.shape).filter(([, schema]) => settingsBlockObjectOf(schema) !== null).map(([key]) => key);
  assert.ok(settingsBlockKeys.includes('worktree'));
  for (const blockKey of settingsBlockKeys) {
    const withLaterKey = { projects: [], [blockKey]: { laterKey: 1 } };
    assert.deepEqual(validateConfig(withLaterKey), { ok: true, config: withLaterKey }, blockKey);
  }
});

test('config file compatibility keeps port zero', () => {
  withStore({ projects: [], port: 0 }, (store) => {
    assert.equal(store.config.port, 0);
  });
});

test('a hand-written skipPermissionsByDefault the schema refuses keeps permission prompts on', () => {
  for (const refusedValue of ['false', 0, null]) {
    withStore({ projects: [], skipPermissionsByDefault: refusedValue }, (store) => {
      assert.equal(store.config.skipPermissionsByDefault, false);
    });
  }
});

test('a legacy packReadTelemetry config key is ignored', () => {
  withStore({ projects: [], packReadTelemetry: false }, (store) => {
    assert.equal('packReadTelemetry' in store.getSettings(), false);
  });
});

test('a config carrying the retired mill and memory keys still loads, and a save keeps them on disk', () => {
  const retiredKeys = {
    millEnabled: false,
    packsAutoRebuild: false,
    packDistiller: { enabled: true, intervalHours: 24 },
    millMetrics: { retainDays: 90, holdoutPercent: 10 },
    memory: { enabled: true, retainDays: 365, distill: { enabled: true } },
  };
  withStore({
    projects: [{ id: 'p1', name: 'proj', path: '/repo/proj', packs: ['house-rules'] }],
    posthog: { enabled: false, packs: ['crew-rules'] },
    ...retiredKeys,
  }, (store, configPath) => {
    const settings = store.getSettings();
    for (const key of Object.keys(retiredKeys)) assert.equal(key in settings, false, key);
    assert.notEqual(store.save((cfg) => { cfg.port = 4125; }), null);
    const onDisk = readJson(configPath);
    for (const [key, value] of Object.entries(retiredKeys)) assert.deepEqual(onDisk[key], value, key);
    assert.deepEqual(block(onDisk.posthog).packs, ['crew-rules']);
  });
});

test('validateConfig rejects malformed known fields', () => {
  const validation = validateConfig({
    projects: [{ id: 7 }],
    port: 70000,
    sessionMemoryReserveMB: Number.POSITIVE_INFINITY,
    debugMode: 'yes',
    worktree: { integrationBranch: 3, share: 'node_modules' },
    repoRoots: ['/repo', 5],
    remote: [],
  });
  assert.equal(validation.ok, false);
  const errors = validation.ok ? [] : validation.errors;
  assert.match(errors.join('\n'), /projects\[0\]\.path must be a string/);
  assert.match(errors.join('\n'), /port must be an integer/);
  assert.match(errors.join('\n'), /sessionMemoryReserveMB must be a finite number/);
  assert.match(errors.join('\n'), /debugMode must be a boolean/);
  assert.match(errors.join('\n'), /worktree\.integrationBranch must be a string/);
  assert.match(errors.join('\n'), /repoRoots must be an array of strings/);
  assert.match(errors.join('\n'), /worktree\.share must be an array of strings/);
  assert.match(errors.join('\n'), /remote must be a plain object/);
  assert.equal(validateConfig(null).ok, false);
  assert.equal(validateConfig([]).ok, false);

  const ruleViolations = validateConfig({
    projects: [{
      path: '/repo',
      resumeSessionId: '--not-a-conversation-id',
      saneYolo: 'yes',
      repos: ['/only-one'],
      agentHome: 'invalid-home',
    }],
  });
  assert.equal(ruleViolations.ok, false);
  const ruleErrors = ruleViolations.ok ? '' : ruleViolations.errors.join('\n');
  assert.match(ruleErrors, /projects\[\]\.resumeSessionId must be a valid conversation id/);
  assert.doesNotMatch(ruleErrors, /resumeSessionId must be a string/);
  assert.match(ruleErrors, /projects\[\]\.saneYolo must be a boolean/);
  assert.doesNotMatch(ruleErrors, /saneYolo must be a string/);
  assert.match(ruleErrors, /projects\[0\]\.repos: /);
  assert.doesNotMatch(ruleErrors, /repos must be a string/);
  assert.match(ruleErrors, /projects\[0\]\.agentHome: /);
  assert.doesNotMatch(ruleErrors, /agentHome must be a string/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-config-load-err-'));
  try {
    const badConfigPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(badConfigPath, JSON.stringify({ projects: [{ path: '/repo', resumeSessionId: '--bad' }] }), 'utf8');
    const loaded = loadConfigFile(badConfigPath, { exitOnError: false });
    assert.ok('error' in loaded);
    assert.match(loaded.message, /projects\[\]\.resumeSessionId must be a valid conversation id/);
    assert.doesNotMatch(loaded.message, /must be a string/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateConfig keeps sandboxAllowedHosts to host names a sandbox cannot turn into a private address', () => {
  const refusedEntries = ['169.254.169.254', '10.0.0.1:443', '[::1]', 'localhost', '127.1', '0x7f.0x1', '*.com', '*', 'https://example.com', 'example.com/path', 'example.com:0', 'example.com:0443', 'app.localhost', '*.dev.localhost'];
  for (const entry of refusedEntries) {
    const validation = validateConfig({ projects: [], sandboxAllowedHosts: [entry] });
    assert.equal(validation.ok, false, entry);
    assert.match(validation.ok ? '' : validation.errors.join('\n'), /sandboxAllowedHosts entries must be host names/, entry);
  }
  assert.equal(validateConfig({ projects: [], sandboxAllowedHosts: ['example.com', '*.internal.example.com', 'registry.example.com:8443'] }).ok, true);
});

test('validateConfig rejects a config missing the projects key entirely', () => {
  const validation = validateConfig({ port: 4123 });
  assert.equal(validation.ok, false);
  assert.match((validation.ok ? [] : validation.errors).join('\n'), /projects must be an array/);
});

test('a config holding customAgents loads, drops the key, and brings the entries back without their args as a custom-agents pack awaiting approval', async () => {
  const declarations = [{ id: 'aider', label: 'Aider', command: 'aider' }, { id: 'gemini', label: 'My Gemini', command: 'my-gemini', args: ['--yolo'] }];
  const packDir = path.join(glimmervoidHomeDir(), 'packs', 'custom-agents');
  fs.rmSync(packDir, { recursive: true, force: true });
  withStore(richConfig({ customAgents: declarations }), (store, configPath) => {
    assert.equal(Object.hasOwn(store.config, 'customAgents'), false);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(configPath, 'utf8')), 'customAgents'), false);
  });
  const read = await readPackDir(packDir, process.env);
  assert.ok(read.ok, JSON.stringify(read));
  assert.deepEqual(read.pack.agentClis, { ok: true, value: [{ id: 'aider', label: 'Aider', command: 'aider', args: [] }, { id: 'gemini', label: 'My Gemini', command: 'my-gemini', args: [] }] });
  const keptWithArgsPath = path.join(glimmervoidHomeDir(), 'custom-agents-with-args.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(keptWithArgsPath, 'utf8')), declarations, 'args stay out of the session-readable pack, kept beside config.json');
  fs.rmSync(keptWithArgsPath, { force: true });
  fs.rmSync(packDir, { recursive: true, force: true });
});

test('save refuses a corrupt fresh read and leaves the file as it is', () => {
  withStore(richConfig(), (store, p) => {
    fs.writeFileSync(p, '{ not json', 'utf8');
    assert.equal(store.save((cfg) => { cfg.port = 4124; }), null);
    assert.equal(fs.readFileSync(p, 'utf8'), '{ not json');
  });
});

test('createConfigStore persists auto-assigned ids, stable across reloads', () => {
  const { dir, p } = writeTmpConfig({ projects: [{ name: 'proj', path: 'C:/proj' }] });
  const prev = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = p;
  try {
    const first = createConfigStore();
    const id = first.config.projects[0].id;
    assert.ok(id, 'id assigned on first load');
    const onDiskProjects = readJson(p).projects;
    assert.ok(Array.isArray(onDiskProjects));
    assert.equal(block(onDiskProjects[0]).id, id, 'assigned id persisted to disk');
    const second = createConfigStore();
    assert.equal(second.config.projects[0].id, id, 'same id on reload (stable session identity)');
  } finally {
    if (prev == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prev != null) process.env.GLIMMERVOID_CONFIG = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a config with guardrails.unreadablePaths boots with them moved to saneYoloUnreadablePaths on disk', () => {
  const { dir, p } = writeTmpConfig({ projects: [], guardrails: { blockedPaths: ['~/keep'], unreadablePaths: ['~/notes', 'relative/folder', '/srv/secrets'] } });
  const prev = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = p;
  try {
    const store = createConfigStore();
    assert.deepEqual(store.getSettings().saneYoloUnreadablePaths, ['~/notes', '/srv/secrets']);
    const onDisk = readJson(p);
    assert.deepEqual(onDisk.saneYoloUnreadablePaths, ['~/notes', '/srv/secrets']);
    assert.deepEqual(block(onDisk.guardrails), { blockedPaths: ['~/keep'] });
  } finally {
    if (prev == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prev != null) process.env.GLIMMERVOID_CONFIG = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createConfigStore removes the retired boot and invalid config copies, which hold secrets', () => {
  const original = { projects: [{ name: 'proj', path: 'C:/proj' }] };
  const { dir, p } = writeTmpConfig(original);
  fs.writeFileSync(`${p}.boot.bak`, '{}', 'utf8');
  fs.writeFileSync(`${p}.invalid.bak`, '{ not json', 'utf8');
  const prev = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = p;
  try {
    createConfigStore();
    assert.equal(fs.existsSync(`${p}.boot.bak`), false);
    assert.equal(fs.existsSync(`${p}.invalid.bak`), false);
  } finally {
    if (prev == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prev != null) process.env.GLIMMERVOID_CONFIG = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('save is an atomic read-modify-write round-trip', () => {
  withStore({ projects: [] }, (store, p) => {
    const out = store.save((cfg) => { cfg.projects.push({ id: 'x1', name: 'x', path: 'C:/x' }); });
    assert.equal(out?.projects.length, 1, 'returns the mutated config');
    const onDiskProjects = readJson(p).projects;
    assert.ok(Array.isArray(onDiskProjects));
    assert.equal(block(onDiskProjects[0]).id, 'x1', 'mutation written to disk');
  });
});

function writeExternalProjectOnce(configPath: string): () => void {
  let hasWritten = false;
  return () => {
    if (hasWritten) return;
    hasWritten = true;
    const onDisk = readJson(configPath);
    fs.writeFileSync(configPath, JSON.stringify({ ...onDisk, projects: [{ id: 'ext', name: 'ext', path: 'C:/ext' }] }, null, 2));
  };
}

function projectIdsOnDisk(configPath: string): unknown[] {
  const onDiskProjects = readJson(configPath).projects;
  assert.ok(Array.isArray(onDiskProjects));
  return onDiskProjects.map((project) => block(project).id);
}

async function rivalSaveDuringRenameOnto(configPath: string, ownSave: () => unknown): Promise<{ isRivalReportedSaved: boolean }> {
  const untracedRenameSync = fs.renameSync;
  let isRivalReportedSaved: boolean | null = null;
  let hasRivalStarted = false;
  fs.renameSync = (fromPath, toPath) => {
    if (!hasRivalStarted && toPath === configPath) {
      hasRivalStarted = true;
      isRivalReportedSaved = saveConfigFileOnce(configPath, (cfg) => { cfg.projects.push({ id: 'rival', name: 'rival', path: 'C:/rival' }); }).ok;
    }
    untracedRenameSync(fromPath, toPath);
  };
  try {
    await ownSave();
  } finally {
    fs.renameSync = untracedRenameSync;
  }
  assert.notEqual(isRivalReportedSaved, null, 'the rival saved while config.json was being renamed');
  return { isRivalReportedSaved: isRivalReportedSaved === true };
}

async function assertNoReportedSaveLostToRival(configPath: string, ownSave: () => unknown): Promise<void> {
  const { isRivalReportedSaved } = await rivalSaveDuringRenameOnto(configPath, ownSave);
  const idsOnDisk = projectIdsOnDisk(configPath);
  assert.ok(idsOnDisk.includes('x2'), 'the save reported as saved is on disk');
  assert.equal(idsOnDisk.includes('rival'), isRivalReportedSaved, 'the rival save is on disk exactly when it was reported as saved');
}

test('save keeps a config.json edit another process writes between its read and its write, or during its rename', async () => {
  await withStoreAsync({ projects: [] }, async (store, configPath) => {
    const writeExternalProject = writeExternalProjectOnce(configPath);
    store.save((cfg) => { writeExternalProject(); cfg.projects.push({ id: 'x1', name: 'x', path: 'C:/x' }); });
    assert.deepEqual(projectIdsOnDisk(configPath), ['ext', 'x1']);
    await assertNoReportedSaveLostToRival(configPath, () => store.save((cfg) => { cfg.projects.push({ id: 'x2', name: 'x2', path: 'C:/x2' }); }));
  });
});

test('saveAsync keeps a config.json edit another process writes between its read and its commit, or during its commit', async () => {
  await withStoreAsync({ projects: [] }, async (store, configPath) => {
    const writeExternalProject = writeExternalProjectOnce(configPath);
    await store.saveAsync((cfg) => { writeExternalProject(); cfg.projects.push({ id: 'x1', name: 'x', path: 'C:/x' }); });
    assert.deepEqual(projectIdsOnDisk(configPath), ['ext', 'x1']);
    await assertNoReportedSaveLostToRival(configPath, () => store.saveAsync((cfg) => { cfg.projects.push({ id: 'x2', name: 'x2', path: 'C:/x2' }); }));
  });
});

test('saveConfigFileOnce keeps a config.json edit another process writes between its read and its write, or during its rename', async () => {
  await withStoreAsync({ projects: [] }, async (_store, configPath) => {
    const writeExternalProject = writeExternalProjectOnce(configPath);
    saveConfigFileOnce(configPath, (cfg) => { writeExternalProject(); cfg.projects.push({ id: 'x1', name: 'x', path: 'C:/x' }); });
    assert.deepEqual(projectIdsOnDisk(configPath), ['ext', 'x1']);
    await assertNoReportedSaveLostToRival(configPath, () => saveConfigFileOnce(configPath, (cfg) => { cfg.projects.push({ id: 'x2', name: 'x2', path: 'C:/x2' }); }));
  });
});

test('every config save gives up and says why when config.json changes on each try, leaving the outside edit and stored secrets in place', async () => {
  await withStoreAsync({ projects: [], telegram: { botToken: 'kept-token' } }, async (store, configPath) => {
    let tryCount = 0;
    const keepChangingTheFile = (config: GlimmervoidConfig): void => {
      tryCount += 1;
      config.telegram = { botToken: 'refused-token' };
      assert.ok(tryCount <= 100, 'the save never gave up');
      fs.writeFileSync(configPath, JSON.stringify({ projects: [{ id: 'x'.repeat(tryCount), name: 'ext', path: 'C:/ext' }] }));
    };
    assert.equal(store.save(keepChangingTheFile), null);
    assert.match(store.lastSaveFailureReason() ?? '', /kept changing/);
    assert.deepEqual(projectIdsOnDisk(configPath), ['x'.repeat(tryCount)]);
    assert.deepEqual(storedSecretsAt(configPath), { 'telegram.botToken': 'kept-token' });

    tryCount = 0;
    store.save(() => ABORT_CONFIG_SAVE);
    assert.equal(await store.saveAsync(keepChangingTheFile), null);
    assert.match(store.lastSaveFailureReason() ?? '', /kept changing/);
    assert.deepEqual(projectIdsOnDisk(configPath), ['x'.repeat(tryCount)]);
    assert.deepEqual(storedSecretsAt(configPath), { 'telegram.botToken': 'kept-token' });

    tryCount = 0;
    const commandLineSave = saveConfigFileOnce(configPath, keepChangingTheFile);
    assert.match(commandLineSave.ok ? '' : commandLineSave.message, /kept changing/);
    assert.deepEqual(projectIdsOnDisk(configPath), ['x'.repeat(tryCount)]);
  });
});

test('a config write a server makes at start never replaces a save another process reports as saved meanwhile', async () => {
  const { dir, p: configPath } = writeTmpConfig({ projects: [{ name: 'needs-id', path: 'C:/needs-id' }] });
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  try {
    const { isRivalReportedSaved } = await rivalSaveDuringRenameOnto(configPath, () => createConfigStore());
    assert.equal(projectIdsOnDisk(configPath).includes('rival'), isRivalReportedSaved);
  } finally {
    if (previousConfigPath == null) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath != null) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a server starting while another process saves config.json keeps in memory exactly the project ids on disk', () => {
  const { dir, p: configPath } = writeTmpConfig({ projects: [{ name: 'needs-id', path: 'C:/needs-id' }] });
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  const untracedReadFileSync = fs.readFileSync;
  let isRivalReportedSaved: boolean | null = null;
  try {
    fs.readFileSync = ((...readArgs: Parameters<typeof fs.readFileSync>) => {
      const content = untracedReadFileSync(...readArgs);
      if (isRivalReportedSaved === null && readArgs[0] === configPath) {
        isRivalReportedSaved = false;
        isRivalReportedSaved = saveConfigFileOnce(configPath, (cfg) => { cfg.projects.push({ id: 'rival', name: 'rival', path: 'C:/rival' }); }).ok;
      }
      return content;
    }) as typeof fs.readFileSync;
    const store = createConfigStore();
    fs.readFileSync = untracedReadFileSync;
    assert.notEqual(isRivalReportedSaved, null, 'the rival saved while the server was starting');
    assert.deepEqual(store.config.projects.map((project) => project.id), projectIdsOnDisk(configPath).filter((id) => id !== 'rival'));
    assert.equal(projectIdsOnDisk(configPath).includes('rival'), isRivalReportedSaved);
  } finally {
    fs.readFileSync = untracedReadFileSync;
    if (previousConfigPath == null) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath != null) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('save returns null when the config file is unreadable', () => {
  withStore({ projects: [] }, (store, p) => {
    fs.rmSync(p);
    assert.equal(store.save((cfg) => { cfg.projects = []; }), null);
  });
});

test('save refuses an invalid fresh read without writing', () => {
  withStore(richConfig(), (store, p) => {
    const invalidContent = JSON.stringify({ projects: [{ id: 'missing-path' }] }, null, 2);
    fs.writeFileSync(p, invalidContent, 'utf8');
    assert.equal(store.save((cfg) => { cfg.port = 4124; }), null);
    assert.equal(fs.readFileSync(p, 'utf8'), invalidContent);
  });
});

test('save refuses an invalid mutation result without writing', () => {
  withStore(richConfig(), (store, p) => {
    const before = fs.readFileSync(p, 'utf8');
    assert.equal(store.save((cfg) => { cfg.port = 70000; }), null);
    assert.equal(fs.readFileSync(p, 'utf8'), before);
  });
});

test('save refuses a suspected external wipe without laundering it', () => {
  withStore(richConfig(), (store, p) => {
    const wipedContent = JSON.stringify({ projects: [] }, null, 2);
    fs.writeFileSync(p, wipedContent, 'utf8');
    assert.equal(store.save((cfg) => { cfg.projects.push({ id: 'x', name: 'x', path: '/x' }); }), null);
    assert.equal(fs.readFileSync(p, 'utf8'), wipedContent);
  });
});

test('save writes a rolling backup before replacing changed config content', () => {
  withStore(richConfig(), (store, p) => {
    const before = readJson(p);
    const out = store.save((cfg) => { cfg.port = 4124; });
    assert.equal(out?.port, 4124);
    assert.deepEqual(readJson(configBackupPathOf(p)), before);
    assert.equal(readJson(p).port, 4124);
  });
});

test('loadConfigFile returns the startup error for corrupt JSON when requested, naming the one backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-cfgstore-corrupt-'));
  const p = path.join(dir, 'config.json');
  fs.writeFileSync(p, '{ not json', 'utf8');
  try {
    const loaded = loadConfigFile(p, { exitOnError: false });
    if (!('error' in loaded)) throw new Error('corrupt JSON must report a startup error');
    assert.ok(loaded.error);
    assert.match(loaded.message, /Could not load/);
    assert.match(loaded.message, /config\.json\.bak/);
    assert.equal(fs.readFileSync(p, 'utf8'), '{ not json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stored watcher.url moves to remote.doormanUrl on load, and a doormanUrl already set wins', () => {
  withStore({ projects: [], watcher: { url: 'https://doorman.example' } }, (_store, configPath) => {
    const stored = readJson(configPath);
    assert.equal(Object.hasOwn(stored, 'watcher'), false);
    assert.equal(block(stored.remote).doormanUrl, 'https://doorman.example');
  });
  withStore({ projects: [], remote: { doormanUrl: 'https://kept.example' }, watcher: { url: 'https://dropped.example' } }, (_store, configPath) => {
    assert.equal(block(readJson(configPath).remote).doormanUrl, 'https://kept.example');
  });
});

test('flat worktree keys nest into the worktree block on load, and a worktree key already set wins', () => {
  const flatKeys = { worktreeRoot: '/wt', worktreeShare: ['.env'], integrationBranch: 'develop' };
  withStore({ projects: [], ...flatKeys, worktree: { root: '/kept' } }, (_store, configPath) => {
    const stored = readJson(configPath);
    assert.deepEqual(Object.keys(flatKeys).filter((key) => Object.hasOwn(stored, key)), []);
    assert.deepEqual(stored.worktree, { root: '/kept', share: ['.env'], integrationBranch: 'develop' });
  });
  withStore({ projects: [], worktreeRoot: null }, (store) => {
    assert.equal(store.config.worktree?.root, '');
  });
});

test('retired detection and worktree switches are dropped from config.json on load', () => {
  const retired = {
    detectBackgroundAgents: false,
    recordSignals: false,
    trace: { enabled: false },
    detectScheduledWakeups: false,
    worktree: { root: '/wt', autoRebase: false, syncOnStart: false, cloneDependencies: false, rerere: false },
    worktreeAutoRebase: false,
  };
  withStore({ projects: [], ...retired }, (store, configPath) => {
    const stored = readJson(configPath);
    for (const key of ['detectBackgroundAgents', 'recordSignals', 'trace', 'detectScheduledWakeups', 'worktreeAutoRebase']) {
      assert.equal(Object.hasOwn(stored, key), false, key);
      assert.equal(Object.hasOwn(store.config, key), false, key);
    }
    assert.deepEqual(stored.worktree, { root: '/wt' });
  });
});

test('a config saved with the question manager loses its rules, its lane account and every project switch on load, and says so', (context) => {
  const printedLines: string[] = [];
  context.mock.method(console, 'log', (line: unknown) => { printedLines.push(String(line)); });
  const savedWithManager = {
    projects: [{ id: 'p1', name: 'proj', path: '/repo/proj', questionManagerOn: true }],
    questionManager: { rules: [{ name: 'Take recommended', pick: 'recommended' }], model: 'haiku' },
    laneAccounts: { 'question-manager': null, 'task-title': null },
  };
  withStore(savedWithManager, (store, configPath) => {
    for (const config of [store.config, readJson(configPath)]) {
      assert.equal(Object.hasOwn(config, 'questionManager'), false);
      assert.deepEqual(config.laneAccounts, { 'task-title': null });
      assert.deepEqual(config.projects, [{ id: 'p1', name: 'proj', path: '/repo/proj' }]);
    }
  });
  assert.ok(printedLines.includes('[config] Removed questionManager, laneAccounts.question-manager: Glimmervoid now owns these behaviors.'), printedLines.join('\n'));
  assert.ok(printedLines.includes('[config] Removed projects[].questionManagerOn: the question manager is gone; agent questions always come to you.'), printedLines.join('\n'));
});

test('a config saved with the built-in Community tab loses its settings and lane account on load, and names the removed values', (context) => {
  const printedLines: string[] = [];
  context.mock.method(console, 'log', (line: unknown) => { printedLines.push(String(line)); });
  const savedWithCommunity = {
    projects: [],
    community: { enabled: true, skill: 'answering-questions', projectId: 2, intervalMinutes: 5 },
    laneAccounts: { community: null, 'task-title': null },
  };
  withStore(savedWithCommunity, (store, configPath) => {
    for (const config of [store.config, readJson(configPath)]) {
      assert.equal(Object.hasOwn(config, 'community'), false);
      assert.deepEqual(config.laneAccounts, { 'task-title': null });
    }
  });
  assert.ok(printedLines.some((line) => line.includes('Removed community (was {"enabled":true,"skill":"answering-questions","projectId":2,"intervalMinutes":5}) and laneAccounts.community (was null)')), printedLines.join('\n'));
});

test('saved Studio and ACP projects and acpAgents are dropped on load while Focus projects stay intact', () => {
  const savedConfig = {
    projects: [
      { id: 'branch-1', name: 'branch', path: '/repo/proj', agent: 'gemini', driverKind: 'acp', branchOf: { parentId: 'main-1', aboutBoxId: 'box-1', aboutTitle: 'src' } },
      { id: 'main-1', name: 'Orchestrator', path: '/studio', agent: 'codex', isStudioMain: true },
      { id: 'acp-only', name: 'ACP', path: '/repo/acp', agent: 'claude-code', driverKind: 'acp' },
      { id: 'custom-acp-proj', name: 'Custom ACP', path: '/repo/custom-acp', agent: 'my-acp' },
      { id: 'focus-1', name: 'focus', path: '/repo/proj', agent: 'codex', driverKind: 'pty', acpMigrationFreshFallback: true },
      { id: 'main-2', name: 'Signed in', path: '/studio2', agent: 'codex', isStudioMain: true, accountId: 'codex-work' },
    ],
    agentAccounts: [
      { id: 'codex-work', agent: 'codex', label: 'work', folder: '/accounts/codex-work' },
      { id: 'my-acp-work', agent: 'my-acp', label: 'ACP work', folder: '/accounts/my-acp-work' },
    ],
    acpAgents: [
      { id: 'codex', label: 'My wrapped Codex', command: '/opt/wrap/codex-acp', args: ['--profile', 'work'] },
      { id: 'my-acp', label: 'Custom ACP', command: '/opt/wrap/my-acp', args: [] },
    ],
  };
  withStore(savedConfig, (store, configPath) => {
    for (const config of [store.config, readJson(configPath)]) {
      const projects = (Array.isArray(config.projects) ? config.projects : []).map(block);
      assert.equal(projects.length, 1);
      assert.equal(projects[0]?.id, 'focus-1');
      assert.equal(projects[0]?.agent, 'codex');
      assert.equal(Object.hasOwn(projects[0] ?? {}, 'driverKind'), false);
      assert.equal(Object.hasOwn(projects[0] ?? {}, 'acpMigrationFreshFallback'), false);
      assert.equal(Object.hasOwn(config, 'acpAgents'), false);
      assert.deepEqual(config.agentAccounts, [{ id: 'codex-work', agent: 'codex', label: 'work', folder: '/accounts/codex-work' }]);
    }
  });
});

test('getSettings falls back to DEFAULT_CONFIG for absent keys', () => {
  withStore({ projects: [] }, (store) => {
    const s = store.getSettings();
    assert.equal(s.linkPreviews, DEFAULT_CONFIG.linkPreviews);
    assert.deepEqual(s.worktree, DEFAULT_CONFIG.worktree);
  });
});

test('a config file naming the retired experimental update channel loses the key on load', () => {
  withStore({ projects: [], updateChannel: 'experimental' }, (store, configPath) => {
    assert.equal(Object.hasOwn(store.config, 'updateChannel'), false);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(configPath, 'utf8')), 'updateChannel'), false);
  });
});

test('a config file naming retired teamReview migrates org, team and autoRebaseMyPrs into github and drops teamReview and its lane account', () => {
  withStore({ projects: [], teamReview: { enabled: true, org: 'acme', team: 'platform', autoRebaseMyPrs: true }, laneAccounts: { 'team-review': 'claude-1', radar: 'claude-2' } }, (store, configPath) => {
    assert.deepEqual(store.config.github, { teams: ['acme/platform'], org: 'acme', autoRebaseMyPrs: true });
    assert.equal(Object.hasOwn(store.config, 'teamReview'), false);
    assert.deepEqual(store.config.laneAccounts, { radar: 'claude-2' });
    const onDisk = readJson(configPath);
    assert.deepEqual(onDisk.github, { teams: ['acme/platform'], org: 'acme', autoRebaseMyPrs: true });
    assert.equal(Object.hasOwn(onDisk, 'teamReview'), false);
    assert.deepEqual(onDisk.laneAccounts, { radar: 'claude-2' });
  });
  withStore({ projects: [], github: { teams: ['acme/existing'], org: 'other', autoRebaseMyPrs: false }, teamReview: { org: 'acme', team: 'platform', autoRebaseMyPrs: true } }, (store) => {
    assert.deepEqual(store.config.github, { teams: ['acme/existing'], org: 'other', autoRebaseMyPrs: false });
    assert.equal(Object.hasOwn(store.config, 'teamReview'), false);
  });
  withStore({ projects: [], teamReview: { enabled: false, org: 'acme', team: 'platform', autoRebaseMyPrs: true } }, (store, configPath) => {
    assert.equal(Object.hasOwn(store.config, 'github'), false);
    assert.equal(Object.hasOwn(store.config, 'teamReview'), false);
    const onDisk = readJson(configPath);
    assert.equal(Object.hasOwn(onDisk, 'github'), false);
    assert.equal(Object.hasOwn(onDisk, 'teamReview'), false);
  });
  withStore({ projects: [], github: { teams: ['acme/platform'] }, teamReview: { enabled: false, autoRebaseMyPrs: true } }, (store) => {
    assert.deepEqual(store.config.github, { teams: ['acme/platform'] });
    assert.equal(Object.hasOwn(store.config, 'teamReview'), false);
  });
});

test('a config file carrying retired Arena project fields strips them on load while keeping the sessions', () => {
  withStore({
    projects: [
      { id: 'c1', name: 'contestant', path: '/repo', raceId: 'race-1', startSha: 'a'.repeat(40), isStartPinned: true, isDoneMeansOff: true },
      { id: 'plain', name: 'plain', path: '/repo' },
    ],
  }, (store, configPath) => {
    assert.deepEqual(store.config.projects.map(({ id }) => id), ['c1', 'plain']);
    for (const field of ['raceId', 'startSha', 'isStartPinned', 'isDoneMeansOff']) {
      assert.equal(Object.hasOwn(store.config.projects[0], field), false, field);
    }
    const onDisk = readJson(configPath);
    const savedContestant = (onDisk.projects as Record<string, unknown>[])[0];
    for (const field of ['raceId', 'startSha', 'isStartPinned', 'isDoneMeansOff']) {
      assert.equal(Object.hasOwn(savedContestant, field), false, field);
    }
  });
});

test('a config file naming retired remote Coder sessions loses the coder block, the toggle and the workspace sessions on load', () => {
  const coderProject = { id: 'remote', name: 'remote', path: '/repo', environment: { name: 'devbox', workspace: 'gv-0123456789ab', remotePort: 4100, branch: 'glimmervoid/session/remote' } };
  const localProject = { id: 'local', name: 'local', path: '/repo' };
  withStore({ projects: [coderProject, localProject], coder: { environments: [] }, remoteSessions: true }, (store, configPath) => {
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    for (const config of [store.config, onDisk]) {
      assert.deepEqual([Object.hasOwn(config, 'coder'), Object.hasOwn(config, 'remoteSessions'), config.projects.map((project: { id: string }) => project.id)], [false, false, ['local']]);
    }
  });
});

test('a saved secret approval that names a vault item and the vault companion keys are dropped on load, and a name-only approval and the vault stay', () => {
  const byProject = { '/repo/app': { OLD_KEY: { reference: 'op://vault/item/field', isAllowed: true }, NEW_KEY: { isAllowed: true } }, '/repo/old': { GONE: { reference: 'op://vault/gone/field', isAllowed: false } } };
  withStore({ projects: [], secrets: { byProject }, vault: { host: '0.0.0.0', port: 7444, token: 'retired-token', lookIn: 'Agents' } }, (store, configPath) => {
    const expected = { byProject: { '/repo/app': { NEW_KEY: { isAllowed: true } } } };
    assert.deepEqual(store.config.secrets, expected);
    const savedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(savedConfig.secrets, expected);
    assert.deepEqual(savedConfig.vault, { lookIn: 'Agents', manager: '1password' });
  });
});

test('a 1Password vault source with no vault set loads and saves as the age file', () => {
  withStore({ projects: [], vault: { manager: '1password', lookIn: '' } }, (store, configPath) => {
    const savedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual([store.config.vault, savedConfig.vault], [{ manager: 'age', lookIn: '' }, { manager: 'age', lookIn: '' }]);
  });
});

test('a save keeps a retired conversationView key', () => {
  withStore({ projects: [], conversationView: true }, (store, configPath) => {
    assert.ok(store.save((config) => { config.debugMode = true; }));
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual([onDisk.conversationView, onDisk.debugMode], [true, true]);
  });
});

test('settingsDefaults is never persisted and leaves other keys on DEFAULT_CONFIG', () => {
  withStore({ projects: [] }, (store, p) => {
    store.getSettings();
    assert.equal('debugMode' in readJson(p), false, 'a launch default writes nothing to config.json');
    assert.equal(store.getSettings().linkPreviews, DEFAULT_CONFIG.linkPreviews, 'unrelated keys are untouched');
  }, { settingsDefaults: { debugMode: true } });
});

test('getSettings redacts the telegram bot token and the PostHog api key to presence flags', () => {
  withStore({ projects: [] }, (store) => {
    store.config.telegram = { botToken: 'tok-secret', chatId: '123' };
    store.config.posthog = { enabled: true, host: 'https://us.posthog.com', apiKey: 'phx_secret', repoPath: '/repo' };
    const settings = store.getSettings();

    assert.equal(SECRET_PRESENCE_SUFFIX, CLIENT_SECRET_PRESENCE_SUFFIX, 'the wire convention the dashboard hydrates from');
    assert.equal(JSON.stringify(settings).includes('tok-secret'), false, 'no bot token anywhere in the payload');
    assert.equal(JSON.stringify(settings).includes('phx_secret'), false, 'no api key anywhere in the payload');
    assert.equal(Object.hasOwn(block(settings.telegram), 'botToken'), false);
    assert.equal(Object.hasOwn(block(settings.posthog), 'apiKey'), false);
    assert.equal(block(settings.telegram).botTokenConfigured, true);
    assert.equal(block(settings.posthog).apiKeyConfigured, true);
    assert.deepEqual(settings.telegram, { chatId: '123', botTokenConfigured: true });

    store.config.telegram = { botToken: '', chatId: '123' };
    store.config.posthog = { enabled: false };
    const cleared = store.getSettings();
    assert.equal(block(cleared.telegram).botTokenConfigured, false, 'an empty string is not a stored credential');
    assert.equal(block(cleared.posthog).apiKeyConfigured, false);
  });
});

test('a secret from the environment wins over the one stored in config.json', () => {
  withSecretEnv({ GLIMMERVOID_POSTHOG_API_KEY: 'phx-from-env', GLIMMERVOID_TELEGRAM_BOT_TOKEN: 'bot-from-env' }, () => {
    const stored = {
      projects: [],
      posthog: { enabled: true, apiKey: 'phx-from-file' },
      telegram: { botToken: 'bot-from-file', chatId: '123' },
    };
    withStore(stored, (store) => {
      assert.equal(block(store.config.posthog).apiKey, 'phx-from-env');
      assert.equal(block(store.config.telegram).botToken, 'bot-from-env');
      assert.equal(block(store.config.telegram).chatId, '123', 'the rest of the block is untouched');
    });
  });
});

test('a save leaves out every secret the environment provides', () => {
  withSecretEnv({ GLIMMERVOID_POSTHOG_API_KEY: 'phx-from-env' }, () => {
    const stored = { projects: [], posthog: { enabled: true, apiKey: 'phx-from-file' } };
    withStore(stored, (store, configPath) => {
      const saved = store.save((config) => {
        config.posthog = { ...block(config.posthog), enabled: false, apiKey: 'phx-from-dashboard' };
      });

      const written = readJson(configPath);
      assert.equal(Object.hasOwn(block(written.posthog), 'apiKey'), false, 'the file carries no api key');
      assert.equal(fs.readFileSync(configPath, 'utf8').includes('phx-'), false, 'no api key anywhere in the file');
      assert.equal(block(written.posthog).enabled, false, 'the rest of the block still persists');
      assert.equal(block(saved?.posthog).apiKey, 'phx-from-env', 'the environment still wins in memory');
    });
  });
});

function secretsFilePath(configPath: string): string {
  return path.join(path.dirname(configPath), 'secrets', 'config-secrets.json');
}

function storedSecretsAt(configPath: string): Record<string, unknown> {
  return block(readJson(secretsFilePath(configPath)).secrets);
}

test('secrets move out of config.json into the secrets file beside it and are saved, cleared and reloaded there', () => {
  withSecretEnv({ GLIMMERVOID_POSTHOG_API_KEY: 'phx-from-env' }, () => {
    const stored = { projects: [], posthog: { enabled: true, apiKey: 'phx-from-file' }, telegram: { botToken: 'bot-from-file', chatId: '123' } };
    withStore(stored, (store, configPath) => {
      assert.equal(fs.readFileSync(configPath, 'utf8').includes('-from-file'), false, 'boot leaves no secret in config.json');
      assert.deepEqual(storedSecretsAt(configPath), { 'posthog.apiKey': 'phx-from-file', 'telegram.botToken': 'bot-from-file' });
      if (process.platform !== 'win32') assert.equal(fs.statSync(secretsFilePath(configPath)).mode & 0o777, 0o600);
      assert.equal(block(store.config.telegram).botToken, 'bot-from-file', 'the moved token still loads');
      assert.equal(block(store.config.posthog).apiKey, 'phx-from-env', 'the environment still wins');

      store.save((config) => { config.telegram = { botToken: 'bot-from-dashboard', chatId: '123' }; });

      assert.equal(fs.readFileSync(configPath, 'utf8').includes('bot-from-dashboard'), false, 'a saved token never reaches config.json');
      assert.deepEqual(storedSecretsAt(configPath), { 'posthog.apiKey': 'phx-from-file', 'telegram.botToken': 'bot-from-dashboard' }, 'the environment value is never stored');
      assert.equal(block(createConfigStore().config.telegram).botToken, 'bot-from-dashboard', 'a restart reads it back');

      store.save((config) => { config.telegram = { chatId: '123' }; });

      assert.deepEqual(storedSecretsAt(configPath), { 'posthog.apiKey': 'phx-from-file' }, 'a cleared token leaves the secrets file');
    });
  });
});

test('a secrets file that cannot be written leaves config.json and its tokens as they were', () => {
  withSecretEnv({}, () => {
    withStore({ projects: [] }, (store, configPath) => {
      fs.writeFileSync(path.join(path.dirname(configPath), 'secrets'), 'not a folder');
      const contentBeforeSave = fs.readFileSync(configPath, 'utf8');

      const saved = store.save((config) => { config.telegram = { botToken: 'bot-from-dashboard', chatId: '123' }; });

      assert.equal(saved, null, 'the save is refused');
      assert.equal(fs.readFileSync(configPath, 'utf8'), contentBeforeSave);

      fs.writeFileSync(configPath, JSON.stringify({ projects: [], telegram: { botToken: 'bot-from-file', chatId: '123' } }));
      const restarted = createConfigStore();

      assert.equal(block(restarted.config.telegram).botToken, 'bot-from-file', 'the token still loads from config.json');
      assert.equal(block(readJson(configPath).telegram).botToken, 'bot-from-file', 'and stays there until it can be moved');
    });
  });
});

test('a token in config.json.bak or hand-written into config.json never survives in the backup', () => {
  withSecretEnv({}, () => {
    withStore({ projects: [] }, (store, configPath) => {
      fs.writeFileSync(configBackupPathOf(configPath), JSON.stringify({ projects: [], telegram: { botToken: 'bot-stale-in-backup', chatId: '123' } }));
      createConfigStore();

      assert.equal(fs.readFileSync(configBackupPathOf(configPath), 'utf8').includes('bot-stale-in-backup'), false, 'boot removes it from the backup');
      assert.equal(block(readJson(configBackupPathOf(configPath)).telegram).chatId, '123', 'and keeps the rest of the backup');

      fs.writeFileSync(configPath, JSON.stringify({ projects: [], telegram: { botToken: 'bot-hand-written', chatId: '123' } }));
      store.save((config) => { config.linkPreviews = false; });

      assert.equal(fs.readFileSync(configBackupPathOf(configPath), 'utf8').includes('bot-hand-written'), false, 'a save backs up the file without it');
      assert.deepEqual(storedSecretsAt(configPath), { 'telegram.botToken': 'bot-hand-written' });
      assert.equal(block(readJson(configPath).telegram).botToken, undefined, 'the config file a sandboxed session may read holds no token');
    });
  });
});

test('two config files in one folder keep their tokens in separate secrets files', () => {
  withSecretEnv({}, () => {
    withStore({ projects: [], telegram: { botToken: 'bot-first-config', chatId: '123' } }, (_store, configPath) => {
      const secondConfigPath = path.join(path.dirname(configPath), 'second.json');
      fs.writeFileSync(secondConfigPath, JSON.stringify({ projects: [], telegram: { botToken: 'bot-second-config', chatId: '456' } }));
      process.env.GLIMMERVOID_CONFIG = secondConfigPath;
      createConfigStore();
      process.env.GLIMMERVOID_CONFIG = configPath;

      assert.equal(block(createConfigStore().config.telegram).botToken, 'bot-first-config');
    });
  });
});

test('getSettings reports a secret the environment alone provides as configured', () => {
  withSecretEnv({ GLIMMERVOID_TELEGRAM_BOT_TOKEN: 'bot-from-env' }, () => {
    withStore({ projects: [], telegram: { chatId: '123' } }, (store) => {
      const settings = store.getSettings();

      assert.equal(block(settings.telegram).botTokenConfigured, true);
      assert.equal(JSON.stringify(settings).includes('bot-from-env'), false, 'the projection still redacts it');
    });
  });
});

test('getSettings exposes environment ownership for both credentials without sending their values', () => {
  withSecretEnv({ GLIMMERVOID_TELEGRAM_BOT_TOKEN: 'telegram-env-secret', GLIMMERVOID_POSTHOG_API_KEY: 'posthog-env-secret' }, () => {
    withStore({ projects: [] }, (store) => {
      const settings = store.getSettings();
      assert.deepEqual(settings.secretSources, {
        'telegram.botToken': 'GLIMMERVOID_TELEGRAM_BOT_TOKEN',
        'posthog.apiKey': 'GLIMMERVOID_POSTHOG_API_KEY',
      });
      assert.equal(JSON.stringify(settings).includes('telegram-env-secret'), false);
      assert.equal(JSON.stringify(settings).includes('posthog-env-secret'), false);
    });
  });
});

test('loading legacy fractional settings migrates counts without rejecting the file or discarding unknown keys', () => {
  withStore({
    projects: [],
    posthog: { maxConcurrentInvestigations: 2.5, minUsersToInvestigate: 1.5, futureKey: 'kept' },
  }, (store) => {
    assert.deepEqual(store.config.posthog, { maxConcurrentInvestigations: 3, minUsersToInvestigate: 2, futureKey: 'kept' });
  });
});

test('every block of the settings payload is picked through the registry spec, so an unlisted key never reaches the dashboard', () => {
  withStore({
    projects: [],
    github: { org: 'PostHog', ignored: true },
    telemetry: { enabled: false, installId: 'install-1' },
    usage: { enabled: true, futureKey: 'kept-on-disk', budget: { dailyUsd: 5, secretLedger: 'x' } },
  }, (store) => {
    const settings = store.getSettings();
    assert.deepEqual(settings.github, { org: 'PostHog', readTokenConfigured: false });
    assert.deepEqual(settings.telemetry, { enabled: false });
    assert.deepEqual(settings.usage, { enabled: true, budget: { dailyUsd: 5 } });
    assert.equal(block(store.config.usage).futureKey, 'kept-on-disk', 'the file keeps what the payload leaves out');
  });
});

test('a config.json still carrying the retired postTurnChecks block loads and leaves it out of the payload', () => {
  withStore({ projects: [], postTurnChecks: { enabled: false, mode: 'fix', rules: { bom: false } } }, (store) => {
    assert.equal('postTurnChecks' in store.getSettings(), false);
  });
});

test('the environment secret bindings shown in Settings and the password leaves of the registry are the same set, so each shows as configured and never as its value', () => {
  const settingsBindings = ENV_SECRET_BINDINGS;
  const boundPaths = settingsBindings.map((binding) => `${binding.blockName}.${binding.secretKey}`).sort();
  const passwordPaths = [...settingsOf(SETTINGS_REGISTRY.sections), ...SETTINGS_REGISTRY.fileOnly]
    .filter((setting) => setting.control === 'password')
    .map((setting) => setting.path)
    .sort();
  assert.deepEqual(passwordPaths, boundPaths);
  for (const binding of settingsBindings) {
    const leaf = settingsBlockSpecFor(binding.blockName).values?.[binding.secretKey];
    assert.equal(leaf?.control, 'password', `${binding.blockName}.${binding.secretKey}`);
  }
});

test('branchGc defaults survive a config save round trip', () => {
  withStore({ projects: [] }, (store, configPath) => {
    const saved = store.save((config) => { config.debugMode = true; });

    assert.equal(saved?.branchGc, undefined);
    assert.deepEqual(store.config.branchGc, DEFAULT_CONFIG.branchGc);
    assert.deepEqual(store.getSettings().branchGc, DEFAULT_CONFIG.branchGc);
    assert.equal(readJson(configPath).branchGc, undefined);
  });
});

const WATCH_DEADLINE_MS = 15000;
const READ_SETTLE_MS = 25;
const SIBLING_EVENT_SETTLE_MS = 100;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + WATCH_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail(`${message} (waited ${WATCH_DEADLINE_MS}ms)`);
}

async function withStoreAsync<T>(
  cfg: ConfigFileContent,
  fn: (store: ConfigStore, configPath: string) => Promise<T>,
): Promise<T> {
  const { dir, p } = writeTmpConfig(cfg);
  const prev = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = p;
  try {
    return await fn(createConfigStore(), p);
  } finally {
    if (prev == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prev != null) process.env.GLIMMERVOID_CONFIG = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface WatchedStore {
  store: ConfigStore;
  configPath: string;
  reloads: GlimmervoidConfig[];
  pendingReloadTimerCount: () => number;
  readAfter: (change: () => void) => Promise<void>;
  reloadAfter: (change: () => void, message: string) => Promise<void>;
}

async function withWatchedStore(cfg: ConfigFileContent, fn: (watched: WatchedStore) => Promise<void>): Promise<void> {
  const { dir, p } = writeTmpConfig(cfg);
  const prev = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = p;
  const timers = manualTimers();
  const reloads: GlimmervoidConfig[] = [];
  const store = createConfigStore({ setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn });
  const stop = store.watchForChanges((reloaded) => { reloads.push(reloaded); });
  const fireReloadAfter = async (change: () => void) => {
    const timersBeforeChange = timers.pending.length;
    change();
    await waitFor(() => timers.pending.length > timersBeforeChange, 'the config.json change never reached the watcher');
    timers.fireAll();
  };
  try {
    await waitForFsWatchToArm();
    await fn({
      store,
      configPath: p,
      reloads,
      pendingReloadTimerCount: () => timers.pending.length,
      readAfter: async (change) => {
        await fireReloadAfter(change);
        await sleep(READ_SETTLE_MS);
      },
      reloadAfter: async (change, message) => {
        const reloadsBeforeChange = reloads.length;
        await fireReloadAfter(change);
        await waitFor(() => reloads.length > reloadsBeforeChange, message);
      },
    });
  } finally {
    stop();
    if (prev == null) delete process.env.GLIMMERVOID_CONFIG;
    if (prev != null) process.env.GLIMMERVOID_CONFIG = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('watchForChanges still sees a hand-edit after a save replaced the file inode, and one a save folded in before the reload fired', async () => {
  await withWatchedStore({ projects: [{ name: 'given-an-id-at-start', path: 'C:/b' }] }, async ({ store, configPath, reloads, readAfter, reloadAfter }) => {
    const lockHeldElsewhere = takeConfigWriteLock(configPath, 1);
    assert.equal(store.save((cfg) => { cfg.projects.push({ id: 'refused', name: 'r', path: 'C:/r' }); }), null, 'a save refuses while another holder keeps the lock');
    lockHeldElsewhere?.release();
    await readAfter(() => store.save((cfg) => { cfg.projects.push({ id: 'from-save', name: 's', path: 'C:/s' }); }));
    assert.equal(reloads.length, 0, 'a self-write does not reload, after a start that rewrote the file and a refused save');

    await reloadAfter(() => fs.writeFileSync(configPath, JSON.stringify({ projects: [{ id: 'hand-edit', name: 'h', path: 'C:/h' }] }, null, 2), 'utf8'), 'hand-edit after a save never reloaded');
    assert.equal(reloads[reloads.length - 1].projects[0].id, 'hand-edit', 'callback carries the edited content');

    await reloadAfter(() => {
      fs.writeFileSync(configPath, JSON.stringify({ port: 4125, projects: [{ id: 'hand-edit', name: 'h', path: 'C:/h' }] }, null, 2), 'utf8');
      store.save((cfg) => { cfg.projects.push({ id: 'saved-after-edit', name: 'a', path: 'C:/a' }); });
    }, 'a hand-edit a save folded in before the reload fired never reloaded');
    const reloadedAfterFold = reloads[reloads.length - 1];
    assert.equal(reloadedAfterFold.port, 4125, 'the reload carries the hand-edit');
    assert.deepEqual(reloadedAfterFold.projects.map((project) => project.id), ['hand-edit', 'saved-after-edit'], 'the reload carries the save');
  });
});

test('watchForChanges rejects invalid and wiped config edits', async () => {
  await withWatchedStore(richConfig(), async ({ configPath, reloads, readAfter, reloadAfter }) => {
    await readAfter(() => fs.writeFileSync(configPath, JSON.stringify({ projects: [{ id: 'bad' }] }, null, 2), 'utf8'));
    assert.equal(reloads.length, 0, 'invalid config must not reload');

    await readAfter(() => fs.writeFileSync(configPath, JSON.stringify({ projects: [] }, null, 2), 'utf8'));
    assert.equal(reloads.length, 0, 'wiped config must not reload');

    await reloadAfter(() => fs.writeFileSync(configPath, JSON.stringify(richConfig({ port: 4124 }), null, 2), 'utf8'), 'valid config after rejected edits never reloaded');
    assert.equal(reloads[0].port, 4124);
  });
});

test('watchForChanges ignores directory events for other files', async () => {
  await withWatchedStore({ projects: [] }, async ({ configPath, reloads, pendingReloadTimerCount }) => {
    const reloadTimersBeforeSiblingWrites = pendingReloadTimerCount();
    fs.writeFileSync(`${configPath}.tmp.9999`, 'not the config', 'utf8');
    fs.writeFileSync(path.join(path.dirname(configPath), 'unrelated.json'), '{}', 'utf8');
    await sleep(SIBLING_EVENT_SETTLE_MS);
    assert.equal(pendingReloadTimerCount(), reloadTimersBeforeSiblingWrites, 'a sibling write schedules no reload');
    assert.equal(reloads.length, 0, 'a sibling write is not a config change');
  });
});

test('watchForChanges returns a closer that releases the fs.watch handle', () => {
  withStore({ projects: [] }, (store) => {
    const stop = store.watchForChanges(() => {});
    assert.equal(typeof stop, 'function', 'returns a closer');
    assert.doesNotThrow(stop);
    assert.doesNotThrow(stop, 'idempotent');
  });
});

test('a hand-edit landing immediately after a self-write is applied, not swallowed', async () => {
  await withWatchedStore({ projects: [] }, async ({ store, configPath, reloads, reloadAfter }) => {
    await reloadAfter(() => {
      store.save((cfg) => { cfg.projects.push({ id: 'from-save', name: 's', path: 'C:/s' }); });
      fs.writeFileSync(configPath, JSON.stringify({
        projects: [{ id: 'from-save', name: 's', path: 'C:/s' }], port: 4321,
      }, null, 2), 'utf8');
    }, 'the hand-edit was swallowed as a self-write');
    assert.equal(reloads[reloads.length - 1].port, 4321);
  });
});

test('a self-write is still suppressed, however many events it produces', async () => {
  await withWatchedStore({ projects: [] }, async ({ store, reloads, readAfter }) => {
    await readAfter(() => store.save((cfg) => { cfg.projects.push({ id: 'a', name: 'a', path: 'C:/a' }); }));
    await readAfter(() => store.save((cfg) => { cfg.projects.push({ id: 'b', name: 'b', path: 'C:/b' }); }));
    assert.deepEqual(reloads, [], 'a save must never reload its own write back through the settings path');
  });
});

test('reverting a hand-edit back to previously written bytes still reloads', async () => {
  await withWatchedStore({ projects: [] }, async ({ store, configPath, reloads, readAfter, reloadAfter }) => {
    await readAfter(() => store.save((cfg) => { cfg.projects.push({ id: 'from-save', name: 's', path: 'C:/s' }); }));
    assert.equal(reloads.length, 0, 'the save itself is suppressed');
    const written = fs.readFileSync(configPath, 'utf8');

    await reloadAfter(() => fs.writeFileSync(configPath, JSON.stringify({
      projects: [{ id: 'from-save', name: 's', path: 'C:/s' }], port: 4321,
    }, null, 2), 'utf8'), 'the hand-edit never reloaded');

    await reloadAfter(() => fs.writeFileSync(configPath, written, 'utf8'), 'the revert was swallowed as a stale self-write');
    assert.equal(reloads[reloads.length - 1].port, undefined, 'the reverted content is what was applied');
  });
});

test('a duplicate event for content already applied is not re-applied', async () => {
  await withWatchedStore({ projects: [] }, async ({ configPath, reloads, readAfter, reloadAfter }) => {
    const edited = JSON.stringify({ projects: [{ id: 'hand', name: 'h', path: 'C:/h' }] }, null, 2);
    await reloadAfter(() => fs.writeFileSync(configPath, edited, 'utf8'), 'the hand-edit never reloaded');

    await readAfter(() => fs.writeFileSync(configPath, edited, 'utf8'));
    assert.equal(reloads.length, 1);
  });
});

test('reverting to bytes that were applied before a save still reloads', async () => {
  await withWatchedStore({ projects: [] }, async ({ store, configPath, reloads, readAfter, reloadAfter }) => {
    const handEdited = JSON.stringify({
      projects: [{ id: 'hand', name: 'h', path: 'C:/h' }], port: 4100,
    }, null, 2);
    await reloadAfter(() => fs.writeFileSync(configPath, handEdited, 'utf8'), 'the hand-edit never reloaded');

    await readAfter(() => store.save((cfg) => { cfg.port = 4200; }));
    assert.equal(reloads.length, 1, 'the save itself is still suppressed');

    await reloadAfter(() => fs.writeFileSync(configPath, handEdited, 'utf8'), 'the revert was swallowed as a stale applied-signature');
    assert.equal(reloads[reloads.length - 1].port, 4100, 'the reverted content is what was applied');
  });
});

test('a saved config.json, and its backup, are owner-only', { skip: process.platform === 'win32' }, async () => {
  await withStoreAsync(richConfig(), async (store, p) => {
    fs.chmodSync(p, 0o644);
    assert.ok(store.save((cfg) => { cfg.port = 4999; }), 'the save succeeded');

    assert.equal(fs.statSync(p).mode & 0o777, CONFIG_FILE_MODE, 'the save repairs a world-readable config');
    assert.equal(fs.statSync(configBackupPathOf(p)).mode & 0o777, CONFIG_FILE_MODE, 'the backup carries the same bytes, so the same mode');
    assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).port, 4999, 'and the content still landed');
  });
});

test('async config saves serialize resume and title changes without synchronous reads or writes', async () => {
  const { dir, p: configPath } = writeTmpConfig(richConfig());
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  const originalReadFileSync = fs.readFileSync;
  const originalWriteFileSync = fs.writeFileSync;
  let synchronousCalls = 0;
  try {
    const store = createConfigStore();
    const rejectSynchronousCall = () => { synchronousCalls++; throw new Error('Unexpected synchronous filesystem call'); };
    fs.readFileSync = rejectSynchronousCall;
    fs.writeFileSync = rejectSynchronousCall;
    const saves = [
      store.saveAsync((config) => { config.projects[0].resumeSessionId = 'conversation'; }),
      store.saveAsync((config) => { config.projects[0].wasActive = true; }),
      store.saveAsync((config) => { config.projects[0].taskTitleState = { taskTitle: 'Newest task', isCustom: false, sources: { refinedTitle: 'Newest task' } }; }),
    ];
    assert.ok((await Promise.all(saves)).every(Boolean));
    await store.idle();
    const persistedConfig = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
    assert.equal(persistedConfig.projects[0].resumeSessionId, 'conversation');
    assert.equal(persistedConfig.projects[0].wasActive, true);
    assert.equal(persistedConfig.projects[0].taskTitleState.taskTitle, 'Newest task');
    assert.equal(synchronousCalls, 0);
  } finally {
    fs.readFileSync = originalReadFileSync;
    fs.writeFileSync = originalWriteFileSync;
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('a session removed by a synchronous save while an async save is in flight stays removed through a later synchronous save', async () => {
  const { dir, p: configPath } = writeTmpConfig(richConfig({ projects: [{ id: 'p1', name: 'proj', path: '/repo/proj' }, { id: 'removed', name: 'gone', path: '/repo/gone' }] }));
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  const originalWriteFile = fs.promises.writeFile;
  const stagedConfigPrefix = `${configPath}.${process.pid}.`;
  const stagedBackupPrefix = `${configBackupPathOf(configPath)}.${process.pid}.`;
  let hasRemovedSession = false;
  let hasSavedSettingsAfterRemoval = false;
  try {
    const store = createConfigStore();
    fs.promises.writeFile = async (...writeArguments: Parameters<typeof originalWriteFile>) => {
      const writtenPath = String(writeArguments[0]);
      if (writtenPath.startsWith(stagedConfigPrefix) && !hasRemovedSession) {
        hasRemovedSession = true;
        assert.ok(store.save((config) => { config.projects = config.projects.filter((project) => project.id !== 'removed'); config.projects[0].name = 'Renamed project'; }));
      }
      if (writtenPath.startsWith(stagedBackupPrefix) && hasRemovedSession && !hasSavedSettingsAfterRemoval) {
        hasSavedSettingsAfterRemoval = true;
        assert.ok(store.save((config) => { config.debugMode = true; }));
      }
      await originalWriteFile(...writeArguments);
    };
    assert.ok(await store.saveAsync((config) => { config.projects[0].resumeSessionId = 'conversation'; }));
    const persistedConfig = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
    assert.equal(hasSavedSettingsAfterRemoval, true);
    assert.deepEqual(persistedConfig.projects.map((project: { id: string }) => project.id), ['p1']);
    assert.equal(persistedConfig.debugMode, true);
    assert.equal(persistedConfig.projects[0].name, 'Renamed project');
    assert.equal(persistedConfig.projects[0].resumeSessionId, 'conversation');
  } finally {
    fs.promises.writeFile = originalWriteFile;
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('an async save refuses invalid config, then accepts a repaired file without poisoning the queue', async () => {
  const { dir, p: configPath } = writeTmpConfig(richConfig());
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  try {
    const store = createConfigStore();
    await fs.promises.writeFile(configPath, '{broken');
    assert.equal(await store.saveAsync((config) => { config.projects[0].wasActive = true; }), null);
    assert.equal(await fs.promises.readFile(configPath, 'utf8'), '{broken');
    await fs.promises.writeFile(configPath, JSON.stringify(richConfig()));
    assert.ok(await store.saveAsync((config) => { config.projects[0].wasActive = true; }));
    assert.equal(JSON.parse(await fs.promises.readFile(configPath, 'utf8')).projects[0].wasActive, true);
  } finally {
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('a hand edit to config.json reaches the live verification and reactions blocks without a restart', async () => {
  await withWatchedStore({ projects: [] }, async ({ store, configPath, reloadAfter }) => {
    const verification = { repos: { '/work/repo': { checks: [{ id: 'unit', command: 'npm test' }], gate: { enabled: true } } } };
    const reactions = { reactions: [{ on: 'session-failed', do: 'notify' }] };
    await reloadAfter(() => {
      fs.writeFileSync(configPath, JSON.stringify({ ...readJson(configPath), verification, reactions }));
    }, 'the hand edit never reloaded');
    assert.deepEqual(store.config.verification, verification);
    assert.deepEqual(store.config.reactions, reactions);
  });
});

test('a codemap check an earlier codemap setup wrote into verification.repos is dropped on load, keeping the other checks and their gate', () => {
  const legacyCheck = { id: 'codemap', command: 'glimmervoid codemap check --home /h --config /c.json' };
  const repos = {
    '/repos/only-codemap': { checks: [legacyCheck], gate: { enabled: true } },
    '/repos/mixed': { checks: [{ id: 'test', command: 'npm test' }, legacyCheck], gate: { enabled: true, required: ['test', 'codemap'] } },
  };
  withStore({ projects: [], verification: { repos } }, (_store, configPath) => {
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).verification.repos, { '/repos/mixed': { checks: [{ id: 'test', command: 'npm test' }], gate: { enabled: true, required: ['test'] } } });
  });
});

test('a saved Wargames seat is dropped on load and every other project stays', () => {
  const kept = { id: 'kept-session', name: 'kept', path: os.tmpdir() };
  const seat = { id: 'wargames-seat', name: 'Wargames - s1', path: os.tmpdir(), attentionOwner: 'wargames' };
  const olderSeat = { id: 'older-seat', name: 'Wargames - s2', path: path.join(os.tmpdir(), 'glimmervoid-wargames-seats', 'wg-1', 's2') };
  withStore({ projects: [seat, olderSeat, kept], sessionOrder: ['wargames-seat', 'kept-session'] }, (store, configPath) => {
    assert.deepEqual(store.config.projects.map((project) => project.id), ['kept-session']);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).projects.map((project: { id: string }) => project.id), ['kept-session']);
    assert.deepEqual(store.retiredWargamesMatchFolders, [path.join(os.tmpdir(), 'glimmervoid-wargames-seats', 'wg-1')]);
  });
});

test('an agent account whose login folder moved from beside the config into the Glimmervoid home is pointed at its new folder', () => {
  const configFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-moved-accounts-'));
  const configPath = path.join(configFolder, 'config.json');
  const oldAccountFolder = path.join(configFolder, 'agent-accounts', 'codex-work');
  fs.mkdirSync(oldAccountFolder, { recursive: true });
  fs.writeFileSync(path.join(oldAccountFolder, 'auth.json'), '{}');
  fs.writeFileSync(configPath, JSON.stringify({ projects: [], agentAccounts: [{ id: 'codex-work', agent: 'codex', label: 'work', folder: oldAccountFolder }] }));
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  process.env.GLIMMERVOID_CONFIG = configPath;
  try {
    prepareConfigFolder({ configPath, glimmervoidHome: glimmervoidHomeDir(), log: { warn: () => {} } });
    const store = createConfigStore();
    const movedAccountFolder = path.join(glimmervoidStatePath('agent-accounts'), 'codex-work');
    assert.equal(store.config.agentAccounts?.[0]?.folder, movedAccountFolder);
    assert.deepEqual(readJson(configPath).agentAccounts, [{ id: 'codex-work', agent: 'codex', label: 'work', folder: movedAccountFolder }]);
    assert.equal(fs.existsSync(path.join(movedAccountFolder, 'auth.json')), true);
  } finally {
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    fs.rmSync(configFolder, { recursive: true, force: true });
  }
});
