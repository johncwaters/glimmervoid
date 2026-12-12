import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_CONFIG } from '../server/config-store.ts';
import type { GlimmervoidConfig, ProjectEntry } from '../server/config-store.ts';
import { createSessionFactory } from '../server/session/session-factory.ts';
import { createSecretsBroker } from '../server/secrets/secrets-broker.ts';
import { waitFor } from './helpers/wait-for.ts';
import { ProjectConfig } from '../shared/contracts/config.ts';
import { glimmervoidHomeDir } from '../server/core/config-path-core.ts';
import { RaceJudge } from '../shared/contracts/race.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { connectControl, controlDeps, createControlServer } from './helpers/control-harness.ts';

const SETUP_CASES = [
  { agent: 'claude-code', setup: { agent: 'claude-code', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }], instructions: '' }, flags: ['--model', 'claude-opus-5-5', '--effort', 'high'] },
  { agent: 'codex', setup: { agent: 'codex', model: 'gpt-6.1-sol', options: [{ id: 'effort', value: 'low' }], instructions: '' }, flags: ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=low'] },
  { agent: 'kimi', setup: { agent: 'kimi', model: 'kimi-code/kimi-for-coding', options: [], instructions: '' }, flags: ['-m', 'kimi-code/kimi-for-coding'] },
] as const;

async function spawnedArgs(project: ProjectEntry, directory: string, hasHookRouter = false): Promise<string[]> {
  const makeSession = createSessionFactory({
    configStore: { configPath: path.join(directory, 'config.json') }, hookRouter: hasHookRouter ? { register: () => {}, unregister: () => {} } : null, getHookPort: () => (hasHookRouter ? 45999 : null),
    getGitWorkspace: () => null, getUserHooks: () => [], resolveHookTools: () => [],
  });
  const config: GlimmervoidConfig = { ...DEFAULT_CONFIG, recordSignals: false, projects: [project] };
  const session = makeSession(project, config);
  const spawnedArgLists: string[][] = [];
  session._spawnCommand = { path: process.execPath, kind: 'exe' };
  session._ptySpawn = (_file, spawnArgs) => {
    spawnedArgLists.push([...spawnArgs]);
    return fakePty();
  };
  try {
    await session.start();
    return spawnedArgLists[0] ?? [];
  } finally {
    session.destroy();
  }
}

for (const { agent, setup, flags } of SETUP_CASES) {
  test(`a persisted ${agent} agent setup reaches the launch on a fresh start and on resume`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-agent-setup-'));
    try {
      const id = `setup-${agent}`;
      const project: ProjectEntry = { ...ProjectConfig.parse({ id, name: id, path: directory, agent, agentSetup: setup }), id, name: id, path: directory };
      const freshArgs = await spawnedArgs(project, directory);
      const resumedArgs = await spawnedArgs({ ...project, resumeSessionId: '4a3d4462-4cf7-4a23-8f00-ccec89a48ba5' }, directory);
      for (const launchArgs of [freshArgs, resumedArgs]) {
        const flagStart = launchArgs.indexOf(flags[0]);
        assert.deepEqual(launchArgs.slice(flagStart, flagStart + flags.length), [...flags], launchArgs.join(' '));
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('a resumed codex session runs in its own folder, not the folder its thread was recorded in', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-codex-resume-'));
  try {
    const project: ProjectEntry = { ...ProjectConfig.parse({ id: 'codex-resume', name: 'codex-resume', path: directory, agent: 'codex' }), id: 'codex-resume', name: 'codex-resume', path: directory };
    const resumedArgs = await spawnedArgs({ ...project, resumeSessionId: '019acb11-1111-7111-8111-111111111111' }, directory);
    const folderFlag = resumedArgs.indexOf('-C');
    assert.notEqual(folderFlag, -1, resumedArgs.join(' '));
    assert.equal(fs.realpathSync(resumedArgs[folderFlag + 1]), fs.realpathSync(directory));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a codex session in a repo whose codex config strips the environment keeps the glimmervoid variables and command', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-codex-shell-env-'));
  const codexHome = path.join(directory, 'codex-home');
  const glimmervoidBin = path.join(glimmervoidHomeDir(os.homedir(), process.env), 'bin');
  const originalPath = process.env.PATH;
  const originalCodexHome = process.env.CODEX_HOME;
  try {
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'), `[projects.${JSON.stringify(directory)}]\ntrust_level = "trusted"\n`);
    fs.mkdirSync(path.join(directory, '.codex'));
    fs.writeFileSync(path.join(directory, '.codex', 'config.toml'), '[shell_environment_policy]\ninherit = "core"\nset = { PATH = "/usr/bin:/bin", PYTEST_ADDOPTS = "-p no:xdist" }\n');
    process.env.PATH = [glimmervoidBin, '/usr/bin', '/bin'].join(path.delimiter);
    process.env.CODEX_HOME = codexHome;
    const project: ProjectEntry = { ...ProjectConfig.parse({ id: 'codex-shell-env', name: 'codex-shell-env', path: directory, agent: 'codex' }), id: 'codex-shell-env', name: 'codex-shell-env', path: directory };
    const launchArgs = await spawnedArgs(project, directory);
    assert.ok(launchArgs.includes('shell_environment_policy.inherit="all"'), launchArgs.join(' '));
    assert.ok(launchArgs.includes(`shell_environment_policy.set.PATH='${[glimmervoidBin, '/usr/bin:/bin'].join(path.delimiter)}'`), launchArgs.join(' '));
  } finally {
    process.env.PATH = originalPath;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    if (originalCodexHome !== undefined) process.env.CODEX_HOME = originalCodexHome;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a codex session ignores untrusted, parent-of-git, symlinked, malformed, or empty-allowlist codex configs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-codex-shell-guard-'));
  const codexHome = path.join(root, 'codex-home');
  const glimmervoidBin = path.join(glimmervoidHomeDir(os.homedir(), process.env), 'bin');
  const originalPath = process.env.PATH;
  const originalCodexHome = process.env.CODEX_HOME;
  try {
    process.env.PATH = [glimmervoidBin, '/usr/bin', '/bin'].join(path.delimiter);
    process.env.CODEX_HOME = codexHome;
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '');

    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.codex', 'config.toml'), '[shell_environment_policy]\nset = { PATH = "/unlisted/only" }\n');
    const repoProject: ProjectEntry = { ...ProjectConfig.parse({ id: 'codex-guard-git', name: 'codex-guard-git', path: repo, agent: 'codex' }), id: 'codex-guard-git', name: 'codex-guard-git', path: repo };
    const unlistedArgs = await spawnedArgs(repoProject, repo);
    assert.ok(!unlistedArgs.some((arg) => arg.startsWith('shell_environment_policy.set.PATH=')), unlistedArgs.join(' '));

    fs.writeFileSync(path.join(codexHome, 'config.toml'), `[projects.${JSON.stringify(repo)}]\ntrust_level = "untrusted"\n`);
    const untrustedArgs = await spawnedArgs(repoProject, repo);
    assert.ok(!untrustedArgs.some((arg) => arg.startsWith('shell_environment_policy.set.PATH=')), untrustedArgs.join(' '));

    fs.writeFileSync(path.join(codexHome, 'config.toml'), `[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n`);
    fs.mkdirSync(path.join(root, '.codex'));
    fs.writeFileSync(path.join(root, '.codex', 'config.toml'), '[shell_environment_policy]\nset = { PATH = "/parent/only" }\n');
    fs.rmSync(path.join(repo, '.codex'), { recursive: true, force: true });
    const parentArgs = await spawnedArgs(repoProject, repo);
    assert.ok(!parentArgs.some((arg) => arg.startsWith('shell_environment_policy.set.PATH=')), parentArgs.join(' '));

    const externalCodex = path.join(root, 'external-codex');
    fs.mkdirSync(externalCodex, { recursive: true });
    fs.writeFileSync(path.join(externalCodex, 'config.toml'), '[shell_environment_policy]\nset = { PATH = "/via-symlink-dir" }\n');
    fs.symlinkSync(externalCodex, path.join(repo, '.codex'));
    const symDirArgs = await spawnedArgs(repoProject, repo);
    assert.ok(!symDirArgs.some((arg) => arg.startsWith('shell_environment_policy.set.PATH=')), symDirArgs.join(' '));
    fs.unlinkSync(path.join(repo, '.codex'));

    fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });
    const deepNesting = `${'['.repeat(200)}${']'.repeat(200)}`;
    fs.writeFileSync(
      path.join(repo, '.codex', 'config.toml'),
      `x = { __proto__.codexPolluted = "yes" }\ndeep = ${deepNesting}\n[shell_environment_policy]\ninclude_only = []\n# set = { PATH = "/commented" }\n`,
    );
    const hostileArgs = await spawnedArgs(repoProject, repo);
    assert.equal(({} as Record<string, unknown>).codexPolluted, undefined);
    assert.ok(!hostileArgs.some((arg) => arg.startsWith('shell_environment_policy.include_only=')), hostileArgs.join(' '));
    assert.ok(!hostileArgs.some((arg) => arg.startsWith('shell_environment_policy.set.PATH=')), hostileArgs.join(' '));

    fs.rmSync(path.join(repo, '.codex', 'config.toml'));
    fs.mkdirSync(path.join(repo, '.codex', 'config.toml'));
    const dirArgs = await spawnedArgs(repoProject, repo);
    assert.ok(dirArgs.includes('shell_environment_policy.inherit="all"'), dirArgs.join(' '));
  } finally {
    process.env.PATH = originalPath;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    if (originalCodexHome !== undefined) process.env.CODEX_HOME = originalCodexHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

type AddSessionReply = { type: string; requestId?: string; ok?: boolean; error?: string | null };

function addSessionOverControl(config: GlimmervoidConfig, message: Record<string, unknown>): AddSessionReply | undefined {
  const connection = connectControl<AddSessionReply>(createControlServer(controlDeps(config, { generateProjectId: () => 'added-with-setup' })));
  connection.send({ type: 'add-session', requestId: 'a1', name: 'with-setup', ...message });
  return connection.sent.find((frame) => frame.requestId === 'a1');
}

for (const { agent, setup, flags } of SETUP_CASES) {
  test(`an add-session carrying a ${agent} model choice starts the session with its model and effort flags`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-add-setup-'));
    try {
      const config: GlimmervoidConfig = { projects: [] };
      const { instructions: _instructions, ...modelChoice } = setup;
      const reply = addSessionOverControl(config, { path: directory, agent, setup: modelChoice });
      assert.equal(reply?.ok, true, reply?.error ?? '');
      const [project] = config.projects;
      assert.ok(project);
      const launchArgs = await spawnedArgs(project, directory);
      const flagStart = launchArgs.indexOf(flags[0]);
      assert.deepEqual(launchArgs.slice(flagStart, flagStart + flags.length), [...flags], launchArgs.join(' '));
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('an add-session refuses a model choice for another agent or with a value unsafe on a command line', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-add-setup-'));
  try {
    const config: GlimmervoidConfig = { projects: [] };
    const otherAgent = addSessionOverControl(config, { path: directory, agent: 'codex', setup: { agent: 'claude-code', model: 'claude-opus-5-5', options: [] } });
    assert.equal(otherAgent?.ok, false);
    const unsafeEffort = addSessionOverControl(config, { path: directory, agent: 'claude-code', setup: { agent: 'claude-code', model: null, options: [{ id: 'effort', value: 'high & calc' }] } });
    assert.equal(unsafeEffort?.ok, false);
    assert.match(unsafeEffort?.error ?? '', /command line/);
    assert.equal(config.projects.length, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a persisted clean home starts Claude Code on project and local settings only, refuses to start without its hooks, and the operator home keeps every source', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-clean-home-'));
  try {
    const project = (agentHome: string): ProjectEntry => ({ ...ProjectConfig.parse({ id: `home-${agentHome}`, name: agentHome, path: directory, agent: 'claude-code', agentHome }), id: `home-${agentHome}`, name: agentHome, path: directory });
    await assert.rejects(spawnedArgs(project('clean'), directory), /cannot start in a clean home/);
    const cleanArgs = await spawnedArgs(project('clean'), directory, true);
    const sourcesAt = cleanArgs.indexOf('--setting-sources');
    assert.deepEqual(cleanArgs.slice(sourcesAt, sourcesAt + 2), ['--setting-sources', 'project,local'], cleanArgs.join(' '));
    assert.equal((await spawnedArgs(project('operator'), directory)).includes('--setting-sources'), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a Claude Code session trusts its own resolved folder in the Claude config before its agent starts, even through a symlink', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-claude-folder-trust-'));
  const previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const claudeConfigPath = path.join(directory, '.claude.json');
  fs.writeFileSync(claudeConfigPath, JSON.stringify({ projects: {} }), { mode: 0o600 });
  process.env.CLAUDE_CONFIG_DIR = directory;
  try {
    const sessionFolder = path.join(fs.realpathSync(directory), 'worktree');
    fs.mkdirSync(sessionFolder);
    const symlinkedSessionFolder = path.join(directory, 'linked-worktree');
    fs.symlinkSync(sessionFolder, symlinkedSessionFolder);
    const project: ProjectEntry = { ...ProjectConfig.parse({ id: 'trust', name: 'trust', path: symlinkedSessionFolder, agent: 'claude-code' }), id: 'trust', name: 'trust', path: symlinkedSessionFolder };
    await spawnedArgs(project, directory);
    const trustedProjects = JSON.parse(fs.readFileSync(claudeConfigPath, 'utf8')).projects;
    assert.equal(trustedProjects[sessionFolder]?.hasTrustDialogAccepted, true);
    assert.equal(trustedProjects[sessionFolder]?.hasClaudeMdExternalIncludesApproved, undefined);
  } finally {
    if (previousClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    if (previousClaudeConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const DESKTOP_ENV_KEYS = ['DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY'] as const;

for (const { graphicalSessionState, waylandDisplay, expectedBusAddress } of [
  { graphicalSessionState: 'inactive', waylandDisplay: undefined, expectedBusAddress: 'disabled:' },
  { graphicalSessionState: 'inactive', waylandDisplay: 'wayland-1', expectedBusAddress: 'unix:path=/run/user/1000/bus' },
  { graphicalSessionState: 'active', waylandDisplay: undefined, expectedBusAddress: 'unix:path=/run/user/1000/bus' },
] as const) {
  test(`a Linux agent launched while the graphical session is ${graphicalSessionState} and WAYLAND_DISPLAY is ${waylandDisplay ?? 'unset'} gets session bus ${expectedBusAddress}`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-desktop-bus-'));
    const previousDesktopEnv = Object.fromEntries(DESKTOP_ENV_KEYS.map((key) => [key, process.env[key]]));
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/run/user/1000/bus';
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    if (waylandDisplay !== undefined) process.env.WAYLAND_DISPLAY = waylandDisplay;
    try {
      const project: ProjectEntry = { ...ProjectConfig.parse({ id: 'bus', name: 'bus', path: directory, agent: 'codex' }), id: 'bus', name: 'bus', path: directory };
      const makeSession = createSessionFactory({
        configStore: { configPath: path.join(directory, 'config.json') }, hookRouter: null, getHookPort: () => null,
        getGitWorkspace: () => null, getUserHooks: () => [], resolveHookTools: () => [],
      });
      const session = makeSession(project, { ...DEFAULT_CONFIG, recordSignals: false, projects: [project] });
      const spawnedBusAddresses: (string | undefined)[] = [];
      session._spawnCommand = { path: process.execPath, kind: 'exe' };
      session._platform = 'linux';
      session._probeGraphicalSession = async () => graphicalSessionState;
      session._ptySpawn = (_file, _spawnArgs, spawnOptions) => {
        spawnedBusAddresses.push(spawnOptions.env?.DBUS_SESSION_BUS_ADDRESS);
        return fakePty();
      };
      try {
        await session.start();
      } finally {
        session.destroy();
      }
      assert.deepEqual(spawnedBusAddresses, [expectedBusAddress]);
    } finally {
      for (const key of DESKTOP_ENV_KEYS) {
        delete process.env[key];
        const previousValue = previousDesktopEnv[key];
        if (previousValue !== undefined) process.env[key] = previousValue;
      }
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('a pack server secret card releases the session start, and denying one server keeps the others the operator allows', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-pack-secret-hold-'));
  let savedSecrets: unknown = {};
  const broker = createSecretsBroker({
    readSecrets: () => savedSecrets,
    writeSecrets: async (mutate) => {
      const nextSecrets = mutate(savedSecrets);
      if (nextSecrets === null) return false;
      savedSecrets = nextSecrets;
      return true;
    },
    currentSource: () => ({ manager: '1password', lookIn: 'Agents' }),
    readSecret: async () => ({ value: 'executor-token-value' }),
  });
  const packServers = [{ name: 'executor', url: 'http://127.0.0.1:4312/mcp', secret: 'EXECUTOR_TOKEN' }, { name: 'other', url: 'https://other.example/mcp', secret: 'OTHER_TOKEN' }];
  const makeSession = createSessionFactory({
    configStore: { configPath: path.join(directory, 'config.json') }, hookRouter: null, getHookPort: () => null,
    getGitWorkspace: () => null, getUserHooks: () => [], resolveHookTools: () => [], getSecretsBroker: () => broker,
    packMcpServers: async () => packServers,
  });
  const id = 'pack-secret-hold';
  const project: ProjectEntry = { ...ProjectConfig.parse({ id, name: id, path: directory, agent: 'claude-code' }), id, name: id, path: directory };
  const session = makeSession(project, { ...DEFAULT_CONFIG, recordSignals: false, projects: [project] });
  const spawns: { args: string[]; env: Record<string, string | undefined> }[] = [];
  session._spawnCommand = { path: process.execPath, kind: 'exe' };
  session._ptySpawn = (_file, spawnArgs, options) => {
    spawns.push({ args: [...spawnArgs], env: { ...options.env } });
    return fakePty();
  };
  try {
    await session.start();
    assert.deepEqual(broker.requestsSnapshot()[id]?.names, ['EXECUTOR_TOKEN', 'OTHER_TOKEN']);
    assert.equal(await broker.decide({ id, choice: 'deny', names: ['OTHER_TOKEN'] }), null);
    await waitFor(() => broker.requestsSnapshot()[id]?.names.join() === 'EXECUTOR_TOKEN', 'the card asks again for the server still allowed');
    assert.equal(await broker.decide({ id, choice: 'allow-once', names: ['EXECUTOR_TOKEN'] }), null);
    await waitFor(() => spawns.length === 1, 'the agent started after the card was answered');
    const [spawn] = spawns;
    assert.ok(spawn);
    const launchText = spawn.args.join(' ');
    assert.match(launchText, /executor/);
    assert.doesNotMatch(launchText, /other\.example/);
    assert.doesNotMatch(launchText, /executor-token-value/);
    assert.equal(spawn.env.GLIMMERVOID_PACK_EXECUTOR_TOKEN, 'executor-token-value');
  } finally {
    session.destroy();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a saved OpenRouter choice loads and starts on the agent default, a Codex one without the conversation it cannot resume, and a race record keeps the model it ran', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-retired-provider-'));
  try {
    const saved = { agent: 'claude-code', provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5', options: [{ id: 'effort', value: 'high' }], instructions: '' };
    const project: ProjectEntry = { ...ProjectConfig.parse({ id: 'retired', name: 'retired', path: directory, agent: 'claude-code', agentSetup: saved }), id: 'retired', name: 'retired', path: directory };
    const launchArgs = await spawnedArgs(project, directory);
    assert.equal(launchArgs.includes('--model'), false, launchArgs.join(' '));
    assert.equal(launchArgs.includes('--effort'), false, launchArgs.join(' '));
    assert.deepEqual(RaceJudge.parse({ setup: saved }).setup, saved);
    const savedCodex = { ...project, id: 'retired-codex', agent: 'codex', agentSetup: { ...saved, agent: 'codex' }, resumeSessionId: '019acb11-1111-7111-8111-111111111111' };
    const codexProject: ProjectEntry = { ...ProjectConfig.parse(savedCodex), id: 'retired-codex', name: 'retired', path: directory };
    const codexArgs = await spawnedArgs(codexProject, directory);
    assert.equal(codexArgs.includes('resume'), false, codexArgs.join(' '));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
