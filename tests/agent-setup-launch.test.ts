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
import { normalizeConfigFile } from '../server/config/config-file.ts';
import { moveRacesOffOpenRouter } from '../server/backend/retired-feature-data.ts';
import { createRaceStore } from '../server/race/race-store.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { connectControl, controlDeps, createControlServer } from './helpers/control-harness.ts';

const SETUP_CASES = [
  { agent: 'claude-code', setup: { agent: 'claude-code', model: 'claude-opus-5-5', options: [{ id: 'effort', value: 'high' }], instructions: '' }, flags: ['--model', 'claude-opus-5-5', '--effort', 'high'] },
  { agent: 'codex', setup: { agent: 'codex', model: 'gpt-6.1-sol', options: [{ id: 'effort', value: 'low' }], instructions: '' }, flags: ['-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=low'] },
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

function fakeCodexAnsweringConfigRead(binDirectory: string, shellPolicy: Record<string, unknown>): void {
  const projectOrigin = { name: { type: 'project', dotCodexFolder: '.codex' }, version: 'sha256:0' };
  const configRead = { config: { shell_environment_policy: shellPolicy }, origins: Object.fromEntries(Object.keys(shellPolicy).map((field) => [`shell_environment_policy.${field}`, projectOrigin])) };
  const script = `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('codex-cli 0.174.0'); process.exit(0); }
let buffered = '';
process.stdin.on('data', (chunk) => {
  const lines = (buffered + chunk).split('\\n');
  buffered = lines.pop();
  for (const line of lines) {
    const message = JSON.parse(line);
    if (message.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
    if (message.id === 2) process.stdout.write(JSON.stringify(message.method === 'config/read' ? { id: 2, result: ${JSON.stringify(configRead)} } : { id: 2, error: { message: 'unsupported' } }) + '\\n');
  }
});
`;
  fs.writeFileSync(path.join(binDirectory, 'fake-codex.mjs'), script.replace('#!/usr/bin/env node\n', ''));
  fs.writeFileSync(path.join(binDirectory, 'codex'), script, { mode: 0o755 });
  fs.writeFileSync(path.join(binDirectory, 'codex.cmd'), '@node "%~dp0fake-codex.mjs" %*\r\n');
}

test('a codex session in a repo whose codex config strips the environment keeps the glimmervoid variables and command', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-codex-shell-env-'));
  const fakeCodexBin = path.join(directory, 'fake-codex-bin');
  const glimmervoidBin = path.join(glimmervoidHomeDir(os.homedir(), process.env), 'bin');
  const originalPath = process.env.PATH;
  try {
    fs.mkdirSync(fakeCodexBin);
    fakeCodexAnsweringConfigRead(fakeCodexBin, { inherit: 'core', set: { PATH: '/usr/bin:/bin', PYTEST_ADDOPTS: '-p no:xdist' } });
    process.env.PATH = [glimmervoidBin, fakeCodexBin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);
    const project: ProjectEntry = { ...ProjectConfig.parse({ id: 'codex-shell-env', name: 'codex-shell-env', path: directory, agent: 'codex' }), id: 'codex-shell-env', name: 'codex-shell-env', path: directory };
    const launchArgs = await spawnedArgs(project, directory);
    assert.ok(launchArgs.includes('shell_environment_policy.inherit="all"'), launchArgs.join(' '));
    assert.ok(launchArgs.includes(`shell_environment_policy.set.PATH='${[glimmervoidBin, '/usr/bin:/bin'].join(path.delimiter)}'`), launchArgs.join(' '));
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(directory, { recursive: true, force: true });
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

test('a saved OpenRouter choice is migrated once onto the agent default, and a Codex one drops the conversation it cannot resume', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-retired-provider-'));
  try {
    const saved = { agent: 'claude-code', provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5', options: [{ id: 'effort', value: 'high' }], instructions: '' };
    const messages: string[] = [];
    const migrated = normalizeConfigFile({
      projects: [
        { id: 'retired', name: 'retired', path: directory, agent: 'claude-code', agentSetup: saved },
        { id: 'retired-codex', name: 'retired', path: directory, agent: 'codex', agentSetup: { ...saved, agent: 'codex' }, resumeSessionId: '019acb11-1111-7111-8111-111111111111' },
      ],
    }, messages);
    assert.equal(messages.some((message) => message.includes('OpenRouter')), true, messages.join('\n'));
    const [project, codexProject] = migrated.projects as ProjectEntry[];
    const launchArgs = await spawnedArgs(project, directory);
    assert.equal(launchArgs.includes('--model'), false, launchArgs.join(' '));
    assert.equal(launchArgs.includes('--effort'), false, launchArgs.join(' '));
    const codexArgs = await spawnedArgs(codexProject, directory);
    assert.equal(codexArgs.includes('resume'), false, codexArgs.join(' '));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a saved race on OpenRouter is migrated once and still loads, its legacy single judge included', async () => {
  const racesFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-retired-provider-races-'));
  try {
    const openRouterSetup = { agent: 'codex', provider: 'openrouter', model: 'openai/gpt-5', options: [{ id: 'effort', value: 'high' }], instructions: '' };
    const nativeSetup = { agent: 'claude-code', provider: 'native', model: 'claude-opus-5-5', options: [], instructions: '' };
    fs.writeFileSync(path.join(racesFolder, 'race-1.json'), JSON.stringify({
      id: 'race-1',
      spec: { version: 1, title: 'Fix', prompt: 'Fix', repoPath: racesFolder, contestants: [{ id: 'c1', label: 'Codex', setup: openRouterSetup }, { id: 'c2', label: 'Opus', setup: nativeSetup }], judge: { setup: openRouterSetup } },
      startSha: 'a'.repeat(40),
      baseBranch: 'main',
      createdAt: 1761740000000,
      sessionIdByContestant: {},
    }));
    await moveRacesOffOpenRouter(racesFolder);
    const race = await createRaceStore({ directory: racesFolder, log: { warn: (message: string) => assert.fail(message) } }).read('race-1');
    assert.deepEqual(race?.spec.contestants.map((contestant) => contestant.setup.model), [null, 'claude-opus-5-5']);
    assert.equal(race?.spec.judges[0]?.setup.model, null);
  } finally {
    fs.rmSync(racesFolder, { recursive: true, force: true });
  }
});
