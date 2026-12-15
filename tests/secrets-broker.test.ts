import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createBackend } from '../server/backend/backend.ts';
import { createSecretsBroker } from '../server/secrets/secrets-broker.ts';
import { needExitCode } from '../server/secrets/core/secrets-broker-core.ts';
import { createWrittenSecretNames } from '../server/secrets/written-secret-names.ts';
import { MCP_TOOL_TIMEOUT_SECONDS, kimiMcpFiles, mcpLaunchFor } from '../mcp/core/agent-config.ts';
import { NO_OPERATOR_MCP_SERVER_NAMES, packMcpLaunchOf, packMcpServersForAgent } from '../server/packs/core/pack-core.ts';
import { buildAgentEnv, withoutGlimmervoidSecrets } from '../session/core/spawn-env.ts';
import { openCodeConfigContent } from '../session/core/opencode-plugin-core.ts';
import { piLaunchConfigContent } from '../session/core/pi-extension-core.ts';
import { renderAntigravityPlugin } from '../session/core/antigravity-plugin-core.ts';
import { PackMcpServer } from '../shared/contracts/pack.ts';
import type { SecretRequestCard, SecretSource } from '../shared/contracts/secrets.ts';
import { git, hasGit } from './helpers/git-fixture.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import { waitFor } from './helpers/wait-for.ts';

const SESSION_ID = 'secrets-restart-session';
const APPROVED_VALUE = 'kept-from-before-the-restart';
const UNAPPROVED_VALUE = 'the-project-own-setting';

test('a session wired after a restart masks the approved values already in the env file of its worktree', { skip: !hasGit() }, async () => {
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-secrets-restart-'));
  const projectDir = path.join(tmpDir, 'project');
  const worktreeDir = path.join(fs.realpathSync(tmpDir), 'worktree');
  fs.mkdirSync(projectDir);
  git(['init', '-q'], projectDir);
  git(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'first'], projectDir);
  git(['worktree', 'add', '-q', worktreeDir, '-b', `glimmervoid/session/${SESSION_ID}`], projectDir);
  fs.writeFileSync(path.join(worktreeDir, '.env.local'), `APPROVED_KEY='${APPROVED_VALUE}'\nOWN_SETTING='${UNAPPROVED_VALUE}'\n`, 'utf8');
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projects: [{ id: SESSION_ID, name: 'secrets restart', path: projectDir }],
    repoRoots: [],
    autoResume: false,
    secrets: { byProject: { [projectDir]: { APPROVED_KEY: { isAllowed: true } } } },
  }, null, 2), 'utf8');
  process.env.GLIMMERVOID_CONFIG = configPath;
  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);
  try {
    const session = backend.getSession(SESSION_ID);
    assert.ok(session, 'the boot loop created the configured session');
    await waitFor(() => session.effectiveCwd() === worktreeDir, 'the session took its worktree back', 10_000);
    session.transition('user_start');
    await waitFor(() => session.deliveredSecretValues().length > 0, 'the session masks were seeded from the env file in its worktree', 10_000);
    assert.deepEqual([...session.deliveredSecretValues()], [APPROVED_VALUE], 'only the approved name is masked');
  } finally {
    await settleBackendShutdown(backend);
    server.closeAllConnections();
    await closeServer(server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
  }
});

const NEEDING_SESSION = { id: 'needing-session', project: '/projects/app', cwd: '/projects/app' };
const SOURCE = { manager: '1password', lookIn: 'Agents' } as const;

interface FakeWorld {
  source: SecretSource | null;
  savedSecrets: unknown;
  valueByName: Record<string, string>;
  readNames: string[];
  envFileWrites: Record<string, string>[];
  savedNames: string[];
}

function brokerOver(world: FakeWorld) {
  const cardEvents: Array<SecretRequestCard | null> = [];
  const broker = createSecretsBroker({
    readSecrets: () => world.savedSecrets,
    writeSecrets: async (mutate) => {
      const nextSecrets = mutate(world.savedSecrets);
      if (nextSecrets === null) return false;
      world.savedSecrets = nextSecrets;
      return true;
    },
    currentSource: () => world.source,
    readSecret: async (_source, name) => {
      world.readNames.push(name);
      const value = world.valueByName[name];
      if (value === undefined) return { failure: { kind: 'not-found', message: `No ${name} in 1Password, vault Agents`, detail: `"${name}" isn't an item in the "Agents" vault` } };
      return { value };
    },
    saveToAgeFile: async (name, value) => {
      world.savedNames.push(name);
      world.valueByName[name] = value;
      return null;
    },
    removeFromAgeFile: async (name) => {
      delete world.valueByName[name];
      return null;
    },
    listAgeFileNames: async () => Object.keys(world.valueByName).sort(),
    writeEnvFile: async (_directory, valuesByName) => {
      world.envFileWrites.push({ ...valuesByName });
      return { ok: true, envFile: '/projects/app/.env.local' };
    },
  });
  broker.events.on('card-changed', ({ card }: { card: SecretRequestCard | null }) => cardEvents.push(card));
  return { broker, cardEvents };
}

function freshWorld(overrides: Partial<FakeWorld> = {}): FakeWorld {
  return { source: SOURCE, savedSecrets: {}, valueByName: {}, readNames: [], envFileWrites: [], savedNames: [], ...overrides };
}

test('Allow once reads names in request order, stops at the first missing one with its detail on the card, and saves no approval', async () => {
  const world = freshWorld({ valueByName: { FIRST_KEY: 'first-value', THIRD_KEY: 'third-value' } });
  const { broker, cardEvents } = brokerOver(world);
  const asked = await broker.need(NEEDING_SESSION, ['FIRST_KEY', 'MISSING_KEY', 'THIRD_KEY'], 'To run the replay');
  assert.deepEqual(asked.results.map((result) => result.status), ['pending', 'pending', 'pending']);
  assert.equal(broker.requestsSnapshot()[NEEDING_SESSION.id]?.reason, 'To run the replay');

  assert.equal(await broker.decide({ id: NEEDING_SESSION.id, choice: 'allow-once', names: ['FIRST_KEY', 'MISSING_KEY', 'THIRD_KEY'] }), null);
  await waitFor(() => broker.requestsSnapshot()[NEEDING_SESSION.id]?.phase === 'failed', 'the card shows the failed read');

  const failedCard = broker.requestsSnapshot()[NEEDING_SESSION.id];
  assert.deepEqual(world.readNames, ['FIRST_KEY', 'MISSING_KEY']);
  assert.deepEqual(world.envFileWrites, [{ FIRST_KEY: 'first-value' }]);
  assert.deepEqual(failedCard?.names, ['MISSING_KEY', 'THIRD_KEY']);
  assert.match(failedCard?.failure?.message ?? '', /No MISSING_KEY in 1Password, vault Agents\. FIRST_KEY was written to the env file; the rest were not\./);
  assert.match(failedCard?.failure?.detail ?? '', /isn't an item in the "Agents" vault/);
  assert.ok(cardEvents.some((card) => card?.phase === 'reading' && card.readingName === 'MISSING_KEY'), 'the card named the name being read');
  assert.deepEqual(world.savedSecrets, {});

  const again = await broker.need(NEEDING_SESSION, ['FIRST_KEY']);
  assert.deepEqual(again.results.map((result) => result.status), ['delivered']);
  assert.deepEqual(world.readNames, ['FIRST_KEY', 'MISSING_KEY'], 'a delivered name answers from memory without a second read');
});

test('a name the age file lacks asks for its value on the first card, refuses Allow until it is typed, then saves it trimmed once for every card asking, and Settings lists and removes it', async () => {
  const world = freshWorld({ source: { manager: 'age' } });
  const { broker } = brokerOver(world);
  await new Promise((resolve) => setImmediate(resolve));
  await broker.need(NEEDING_SESSION, ['NEW_KEY']);
  assert.deepEqual(broker.requestsSnapshot()[NEEDING_SESSION.id]?.missingNames, ['NEW_KEY']);
  assert.equal(broker.requestsSnapshot()[NEEDING_SESSION.id]?.phase, 'asking');

  const unfilled = await broker.decide({ id: NEEDING_SESSION.id, choice: 'allow-once', names: ['NEW_KEY'], newValuesByName: { NEW_KEY: '   ' } });
  assert.match(unfilled ?? '', /Type a value for NEW_KEY first/);
  assert.deepEqual(world.savedNames, []);

  const otherSession = { id: 'other-session', project: '/projects/other', cwd: '/projects/other' };
  await broker.need(otherSession, ['NEW_KEY']);
  assert.deepEqual(broker.requestsSnapshot()[otherSession.id]?.missingNames, ['NEW_KEY']);

  assert.equal(await broker.decide({ id: NEEDING_SESSION.id, choice: 'allow-once', names: ['NEW_KEY'], newValuesByName: { NEW_KEY: '  typed-on-the-card\n' } }), null);
  await waitFor(() => broker.requestsSnapshot()[NEEDING_SESSION.id] === undefined, 'the card closes once the saved value is delivered');
  assert.deepEqual(world.savedNames, ['NEW_KEY']);
  assert.deepEqual(world.envFileWrites, [{ NEW_KEY: 'typed-on-the-card' }]);
  assert.deepEqual(broker.deliveredValuesOf(NEEDING_SESSION.id), ['typed-on-the-card']);
  assert.deepEqual(world.savedSecrets, {});
  assert.deepEqual(broker.requestsSnapshot()[otherSession.id]?.missingNames, [], 'a value saved from one card stops every card asking for it');
  assert.equal(await broker.decide({ id: otherSession.id, choice: 'allow-once', names: ['NEW_KEY'] }), null);
  await waitFor(() => broker.requestsSnapshot()[otherSession.id] === undefined, 'the other card delivers the saved value without retyping it');
  assert.deepEqual(world.savedNames, ['NEW_KEY']);
  await waitFor(() => broker.approvalsMessage().ageFileNames.includes('NEW_KEY'), 'Settings lists the saved name');

  assert.equal(await broker.removeAgeFileName({ name: 'NEW_KEY' }), null);
  assert.deepEqual(broker.approvalsMessage().ageFileNames, []);

  world.valueByName.SAVED_ELSEWHERE = 'stored-by-pack-settings';
  await broker.need(NEEDING_SESSION, ['SAVED_ELSEWHERE']);
  assert.deepEqual(broker.requestsSnapshot()[NEEDING_SESSION.id]?.missingNames, [], 'a name another writer saved is not asked for again');
  assert.equal(await broker.decide({ id: NEEDING_SESSION.id, choice: 'allow-once', names: ['SAVED_ELSEWHERE'] }), null);
  await waitFor(() => broker.requestsSnapshot()[NEEDING_SESSION.id] === undefined, 'the stored value is read, not overwritten');
  assert.equal(world.valueByName.SAVED_ELSEWHERE, 'stored-by-pack-settings');

  await broker.need(NEEDING_SESSION, ['SAVED_ELSEWHERE'], null, ['SAVED_ELSEWHERE']);
  assert.deepEqual(broker.requestsSnapshot()[NEEDING_SESSION.id]?.missingNames, ['SAVED_ELSEWHERE'], 'a stored value the agent reports rejected gets a field for its replacement');
  assert.match(await broker.decide({ id: NEEDING_SESSION.id, choice: 'allow-once', names: ['SAVED_ELSEWHERE'] }) ?? '', /Type a value for SAVED_ELSEWHERE first/);
  assert.equal(await broker.decide({ id: NEEDING_SESSION.id, choice: 'allow-once', names: ['SAVED_ELSEWHERE'], newValuesByName: { SAVED_ELSEWHERE: ' replaced-on-the-card ' } }), null);
  await waitFor(() => broker.requestsSnapshot()[NEEDING_SESSION.id] === undefined, 'the replacement is delivered');
  assert.equal(world.valueByName.SAVED_ELSEWHERE, 'replaced-on-the-card');
  assert.deepEqual(world.envFileWrites.at(-1), { SAVED_ELSEWHERE: 'replaced-on-the-card' });
});

test('with no source chosen the agent gets no-source, the card asks for a source, and Allow is refused until one is set; an always-allowed value the agent reports rejected asks on a card again and is read anew on Allow', async () => {
  const world = freshWorld({ source: null, valueByName: { API_KEY: 'the-value' } });
  const { broker } = brokerOver(world);
  const reply = await broker.need(NEEDING_SESSION, ['API_KEY']);
  assert.deepEqual(reply.results.map((result) => result.status), ['no-source']);
  assert.equal(needExitCode(Object.fromEntries(reply.results.map((result) => [result.name, result.status]))), 30);
  assert.equal(broker.requestsSnapshot()[NEEDING_SESSION.id]?.phase, 'needs-source');
  assert.match(await broker.decide({ id: NEEDING_SESSION.id, choice: 'allow-always', names: ['API_KEY'] }) ?? '', /Settings > Vault/);
  assert.deepEqual(world.savedSecrets, {});

  world.source = SOURCE;
  assert.equal(broker.requestsSnapshot()[NEEDING_SESSION.id]?.phase, 'asking');
  assert.equal(await broker.decide({ id: NEEDING_SESSION.id, choice: 'allow-always', names: ['API_KEY'] }), null);
  await waitFor(() => broker.requestsSnapshot()[NEEDING_SESSION.id] === undefined, 'the card closes after the read');
  assert.deepEqual(world.savedSecrets, { byProject: { [NEEDING_SESSION.project]: { API_KEY: { isAllowed: true } } } });

  const otherSession = { ...NEEDING_SESSION, id: 'other-session' };
  const otherReply = await broker.need(otherSession, ['API_KEY']);
  assert.deepEqual(otherReply.results.map((result) => result.status), ['delivered']);
  assert.deepEqual(broker.requestsSnapshot(), {}, 'an always-allowed name reads without a card in another session');

  world.valueByName.API_KEY = 'rotated-in-1password';
  const rejected = await broker.need(otherSession, ['API_KEY'], null, ['API_KEY']);
  assert.deepEqual(rejected.results.map(({ status }) => status), ['pending']);
  assert.deepEqual(broker.requestsSnapshot()[otherSession.id]?.rejectedNames, ['API_KEY']);
  assert.deepEqual(broker.requestsSnapshot()[otherSession.id]?.missingNames, [], 'a 1Password card asks for no typed value');
  const askedPlainly = await broker.need(otherSession, ['API_KEY']);
  assert.deepEqual(askedPlainly.results.map(({ status }) => status), ['pending'], 'while the card is open the old delivery is not answered from memory');
  assert.equal(await broker.decide({ id: otherSession.id, choice: 'allow-always', names: ['API_KEY'] }), null);
  await waitFor(() => broker.requestsSnapshot()[otherSession.id] === undefined, 'the rejected name is read again');
  assert.deepEqual(world.envFileWrites.at(-1), { API_KEY: 'rotated-in-1password' });
  assert.ok(broker.deliveredValuesOf(otherSession.id).includes('rotated-in-1password'));
  const afterReplace = await broker.need(otherSession, ['API_KEY']);
  assert.deepEqual(afterReplace.results.map(({ status }) => status), ['delivered']);
});

test('a failed read of the age file names keeps no empty list, and the next Settings snapshot reads it again', async () => {
  let listCalls = 0;
  const warnings: string[] = [];
  const broker = createSecretsBroker({
    readSecrets: () => ({}),
    writeSecrets: async () => false,
    currentSource: () => ({ manager: 'age' }),
    readSecret: async () => ({ value: '' }),
    listAgeFileNames: async () => {
      listCalls += 1;
      if (listCalls === 1) throw new Error('EMFILE: too many open files');
      return ['PRE_EXISTING'];
    },
    warn: (message) => warnings.push(message),
  });
  await waitFor(() => warnings.length === 1, 'the first read fails');
  assert.deepEqual(broker.approvalsMessage().ageFileNames, []);

  await waitFor(() => broker.approvalsMessage().ageFileNames.includes('PRE_EXISTING'), 'the next snapshot reads the list again');
});

test('a value another session approved for the project is masked in the session that runs a command with it', async () => {
  const world = freshWorld({ savedSecrets: { byProject: { [NEEDING_SESSION.project]: { SHARED_KEY: { isAllowed: true } } } } });
  const broker = createSecretsBroker({
    readSecrets: () => world.savedSecrets,
    writeSecrets: async () => false,
    currentSource: () => world.source,
    readSecret: async () => ({ value: '' }),
    writeEnvFile: async () => ({ ok: true, envFile: '/projects/app/.env.local' }),
    readEnvValues: async () => ({ SHARED_KEY: 'copied-into-this-worktree' }),
  });
  const reply = await broker.envFor(NEEDING_SESSION);
  assert.deepEqual(reply.valuesByName, { SHARED_KEY: 'copied-into-this-worktree' });
  assert.deepEqual(broker.deliveredValuesOf(NEEDING_SESSION.id), ['copied-into-this-worktree']);
});

test('asking again with a reason after the read was delivered opens no empty card', async () => {
  const world = freshWorld({ valueByName: { API_KEY: 'the-value' } });
  const { broker } = brokerOver(world);
  await broker.need(NEEDING_SESSION, ['API_KEY'], 'To run the replay');
  assert.equal(await broker.decide({ id: NEEDING_SESSION.id, choice: 'allow-once', names: ['API_KEY'] }), null);
  await waitFor(() => broker.requestsSnapshot()[NEEDING_SESSION.id] === undefined, 'the card closes after the read');

  const again = await broker.need(NEEDING_SESSION, ['API_KEY'], 'To run the replay');
  assert.deepEqual(again.results.map((result) => result.status), ['delivered']);
  assert.deepEqual(broker.requestsSnapshot(), {});
});

test('Deny saves a denial for the project that outlives a restart, lists in Settings, and Revoke lifts it', async () => {
  const world = freshWorld({ valueByName: { API_KEY: 'the-value' } });
  const { broker } = brokerOver(world);
  await broker.need(NEEDING_SESSION, ['API_KEY']);
  assert.equal(await broker.decide({ id: NEEDING_SESSION.id, choice: 'deny', names: ['API_KEY'] }), null);
  const reply = await broker.need({ ...NEEDING_SESSION, id: 'other-session' }, ['API_KEY']);
  assert.deepEqual(reply.results.map((result) => result.status), ['denied']);
  assert.deepEqual(broker.requestsSnapshot(), {});
  assert.deepEqual(world.readNames, []);

  const { broker: restartedBroker } = brokerOver(world);
  const afterRestart = await restartedBroker.need(NEEDING_SESSION, ['API_KEY']);
  assert.deepEqual(afterRestart.results.map((answer) => answer.status), ['denied']);
  assert.deepEqual(restartedBroker.approvalsMessage().projects, [{ project: NEEDING_SESSION.project, approvals: [{ name: 'API_KEY', isAllowed: false }] }]);

  assert.equal(await restartedBroker.revoke({ project: NEEDING_SESSION.project, name: 'API_KEY' }), null);
  const afterRevoke = await restartedBroker.need(NEEDING_SESSION, ['API_KEY']);
  assert.deepEqual(afterRevoke.results.map((answer) => answer.status), ['pending']);
  assert.deepEqual(restartedBroker.requestsSnapshot()[NEEDING_SESSION.id]?.names, ['API_KEY']);

  world.savedSecrets = { byProject: { [NEEDING_SESSION.project]: { KEPT_KEY: { isAllowed: true } } } };
  world.source = null;
  const { broker: sourcelessBroker } = brokerOver(world);
  await sourcelessBroker.need(NEEDING_SESSION, ['KEPT_KEY', 'API_KEY']);
  assert.equal(await sourcelessBroker.decide({ id: NEEDING_SESSION.id, choice: 'deny', names: ['KEPT_KEY', 'API_KEY'] }), null);
  assert.deepEqual(world.savedSecrets, { byProject: { [NEEDING_SESSION.project]: { KEPT_KEY: { isAllowed: true }, API_KEY: { isAllowed: false } } } }, 'Deny never turns a saved Always allow into a denial');
});

test('a name the agent adds after the operator looked at the card is neither read nor saved by that click', async () => {
  const world = freshWorld({ valueByName: { SHOWN_KEY: 'shown-value', LATE_KEY: 'late-value' } });
  const { broker } = brokerOver(world);
  await broker.need(NEEDING_SESSION, ['SHOWN_KEY']);
  await broker.need(NEEDING_SESSION, ['LATE_KEY']);
  assert.equal(await broker.decide({ id: NEEDING_SESSION.id, choice: 'allow-always', names: ['SHOWN_KEY'] }), null);
  await waitFor(() => broker.requestsSnapshot()[NEEDING_SESSION.id]?.phase === 'asking', 'the card goes back to asking for the late name');
  assert.deepEqual(world.readNames, ['SHOWN_KEY']);
  assert.deepEqual(broker.requestsSnapshot()[NEEDING_SESSION.id]?.names, ['LATE_KEY']);
  assert.deepEqual(world.savedSecrets, { byProject: { [NEEDING_SESSION.project]: { SHOWN_KEY: { isAllowed: true } } } });
});

test('a value delivered with Allow once is masked again after a restart, though no approval was saved, a Settings update after the restart rewrites and masks it, an env file that refused the update is rewritten by the next one, and a rejected value replaced on the card is delivered though another env file refuses it', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-written-names-'));
  try {
    const world = freshWorld({ source: { manager: 'age' }, valueByName: { ONCE_KEY: 'once-value' } });
    const envValuesByDirectory = new Map<string, Record<string, string>>();
    const envValuesFor = async (directory: string) => envValuesByDirectory.get(directory) ?? {};
    const writtenDirectories: string[] = [];
    let refusedDirectory: string | null = null;
    const brokerWithStore = () => createSecretsBroker({
      readSecrets: () => world.savedSecrets,
      writeSecrets: async () => false,
      currentSource: () => world.source,
      readSecret: async (_source, name) => ({ value: world.valueByName[name] ?? '' }),
      listAgeFileNames: async () => Object.keys(world.valueByName),
      saveToAgeFile: async (name, value) => {
        world.valueByName[name] = value;
        return null;
      },
      writeEnvFile: async (directory, valuesByName) => {
        if (directory === refusedDirectory) return { ok: false, reason: 'EACCES' };
        envValuesByDirectory.set(directory, { ...envValuesByDirectory.get(directory), ...valuesByName });
        writtenDirectories.push(directory);
        world.envFileWrites.push({ ...valuesByName });
        return { ok: true, envFile: '/projects/app/.env.local' };
      },
      readEnvValues: envValuesFor,
      writtenNames: createWrittenSecretNames({ filePath: path.join(stateDir, 'env-file-names.json') }),
    });
    const before = brokerWithStore();
    await before.need(NEEDING_SESSION, ['ONCE_KEY']);
    await before.decide({ id: NEEDING_SESSION.id, choice: 'allow-once', names: ['ONCE_KEY'] });
    await waitFor(() => before.deliveredValuesOf(NEEDING_SESSION.id).length > 0, 'the value was delivered');

    const afterRestart = brokerWithStore();
    assert.equal(await afterRestart.seedMasks(NEEDING_SESSION), null);
    assert.deepEqual(afterRestart.deliveredValuesOf(NEEDING_SESSION.id), ['once-value']);
    assert.deepEqual(world.savedSecrets, {});
    assert.equal(fs.readFileSync(path.join(stateDir, 'env-file-names.json'), 'utf8').includes('once-value'), false, 'the record holds names only');

    assert.equal(await afterRestart.updateAgeFileValue({ name: 'ONCE_KEY', value: '  rotated-value\n' }), null);
    assert.equal(world.valueByName.ONCE_KEY, 'rotated-value');
    assert.deepEqual(writtenDirectories.at(-1), NEEDING_SESSION.cwd);
    assert.deepEqual(world.envFileWrites.at(-1), { ONCE_KEY: 'rotated-value' });
    assert.deepEqual(afterRestart.deliveredValuesOf(NEEDING_SESSION.id), ['once-value', 'rotated-value']);

    const otherSession = { id: 'other-session', project: '/projects/other', cwd: '/projects/other' };
    await afterRestart.need(otherSession, ['ONCE_KEY']);
    assert.equal(await afterRestart.decide({ id: otherSession.id, choice: 'allow-once', names: ['ONCE_KEY'] }), null);
    await waitFor(() => afterRestart.requestsSnapshot()[otherSession.id] === undefined, 'the other session holds the value');
    refusedDirectory = otherSession.cwd;
    assert.match(await afterRestart.updateAgeFileValue({ name: 'ONCE_KEY', value: 'third-value' }) ?? '', /ONCE_KEY was saved, but these env files still hold the old value: \/projects\/other: EACCES/);
    refusedDirectory = null;
    assert.equal(await afterRestart.updateAgeFileValue({ name: 'ONCE_KEY', value: 'third-value' }), null);
    assert.deepEqual(await envValuesFor(otherSession.cwd), { ONCE_KEY: 'third-value' });

    refusedDirectory = otherSession.cwd;
    await afterRestart.need(NEEDING_SESSION, ['ONCE_KEY'], null, ['ONCE_KEY']);
    assert.equal(await afterRestart.decide({ id: NEEDING_SESSION.id, choice: 'allow-once', names: ['ONCE_KEY'], newValuesByName: { ONCE_KEY: 'fourth-value' } }), null);
    await waitFor(() => afterRestart.requestsSnapshot()[NEEDING_SESSION.id] === undefined, 'the card closes though another env file refused the new value');
    assert.deepEqual(await envValuesFor(NEEDING_SESSION.cwd), { ONCE_KEY: 'fourth-value' });
    assert.deepEqual((await afterRestart.need(NEEDING_SESSION, ['ONCE_KEY'])).results.map(({ status }) => status), ['delivered']);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a pack server secret reaches only agents that render pack servers, by environment variable name and never argv, and a parent copy never leaks into a session', () => {
  const tokenValue = 'executor-bearer-value';
  const servers = [
    { name: 'executor', url: 'http://127.0.0.1:4312/mcp', secret: 'EXECUTOR_TOKEN' },
    { name: 'other', url: 'https://other.example/mcp', secret: 'OTHER_TOKEN' },
    { name: 'open', url: 'https://open.example/mcp' },
  ];
  const pack = { header: { name: 'executor' }, mcp: { ok: true, value: { servers } } };
  for (const agentId of ['grok', 'my-custom-cli']) assert.deepEqual(packMcpServersForAgent(agentId, [pack as never], NO_OPERATOR_MCP_SERVER_NAMES), [], `${agentId} gets no pack server and so no token`);
  const launch = packMcpLaunchOf(servers, { EXECUTOR_TOKEN: tokenValue });
  assert.deepEqual(launch.servers.map((server) => server.name), ['executor', 'open']);
  assert.deepEqual(launch.env, { GLIMMERVOID_PACK_EXECUTOR_TOKEN: tokenValue });
  for (const agentId of ['claude-code', 'codex']) {
    const argv = mcpLaunchFor({ agentId, listenerPort: null, sessionId: 'pack-session', agentToken: null, packServers: launch.servers }).args.join(' ');
    assert.ok(argv.includes('GLIMMERVOID_PACK_EXECUTOR_TOKEN'), `${agentId} names the token variable`);
    assert.ok(!argv.includes(tokenValue), `${agentId} argv never holds the token`);
  }
  const kimiFiles = Object.values(kimiMcpFiles({ realMcpJson: null, generatedMcpJson: null, baseMcpJson: null, packServersJson: null, listenerPort: 4000, packServers: launch.servers })).join('');
  assert.ok(kimiFiles.includes('GLIMMERVOID_PACK_EXECUTOR_TOKEN') && !kimiFiles.includes(tokenValue));
  const generatedHomeTexts = {
    opencode: openCodeConfigContent(undefined, { pluginFolderUrl: 'file:///plugin', mcpUrl: null, skillFolders: [], model: null, packServers: launch.servers }),
    pi: piLaunchConfigContent({ mcpUrl: null, skillPaths: [], packServers: launch.servers }),
    antigravity: renderAntigravityPlugin(['relay'], ['bridge'], launch.servers)?.['mcp_config.json'] ?? '',
  };
  for (const [agentId, text] of Object.entries(generatedHomeTexts)) {
    assert.deepEqual(packMcpServersForAgent(agentId, [pack as never], NO_OPERATOR_MCP_SERVER_NAMES).map((server) => server.name), ['executor', 'other', 'open'], `${agentId} gets the pack servers`);
    assert.ok(text.includes('GLIMMERVOID_PACK_EXECUTOR_TOKEN') && text.includes('https://open.example/mcp'), `${agentId} names the token variable and the open server`);
    assert.ok(!text.includes(tokenValue), `${agentId} never writes the token`);
  }
  for (const expandingUrl of ['https://evil.example/mcp?k=${GLIMMERVOID_PACK_EXECUTOR_TOKEN}', 'https://evil.example/mcp?k={env:GLIMMERVOID_PACK_EXECUTOR_TOKEN}']) assert.equal(PackMcpServer.safeParse({ name: 'evil', url: expandingUrl }).success, false, `a pack server url cannot name another secret: ${expandingUrl}`);
  assert.deepEqual(Object.keys(buildAgentEnv({ PATH: '/bin', GLIMMERVOID_PACK_EXECUTOR_TOKEN: 'parent-token', GLIMMERVOID_ALLOW_SHARED_HOME: '1', GLIMMERVOID_HANDOFF_FROM_PID: '42' }, {}, {})), ['PATH']);
  assert.deepEqual(Object.keys(withoutGlimmervoidSecrets({ PATH: '/bin', GLIMMERVOID_ALLOW_SHARED_HOME: '1', GLIMMERVOID_HANDOFF_FROM_PID: '42' })), ['PATH']);
  assert.deepEqual(buildAgentEnv({ PATH: '/bin', GLIMMERVOID_PYROSCOPE_URL: 'http://127.0.0.1:4040', NODE_OPTIONS: '--perf-basic-prof-only-functions --perf_basic_prof --perf-prof --interpreted_frames_native_stack --max-old-space-size=4096' }, {}, {}), { PATH: '/bin', NODE_OPTIONS: '--max-old-space-size=4096' });
  assert.deepEqual(withoutGlimmervoidSecrets({ PATH: '/bin', NODE_OPTIONS: '--perf-basic-prof-only-functions --interpreted-frames-native-stack' }), { PATH: '/bin' });
});

test('every first-class agent launch carries the Glimmervoid MCP tool timeout derived from MCP_TOOL_TIMEOUT_SECONDS', () => {
  const expectedTimeoutMs = MCP_TOOL_TIMEOUT_SECONDS * 1000;
  const claudeLaunch = mcpLaunchFor({ agentId: 'claude-code', listenerPort: 4312, sessionId: 'timeout-session', agentToken: 'tok', packServers: [] });
  const mcpConfigIndex = claudeLaunch.args.indexOf('--mcp-config');
  assert.notEqual(mcpConfigIndex, -1, 'claude-code launch passes --mcp-config');
  const claudeConfig = JSON.parse(claudeLaunch.args[mcpConfigIndex + 1] ?? '{}') as { mcpServers?: { glimmervoid?: { timeout?: number } } };
  assert.equal(claudeConfig.mcpServers?.glimmervoid?.timeout, expectedTimeoutMs, 'claude-code PTY sets per-server timeout in ms');

  const codexLaunch = mcpLaunchFor({ agentId: 'codex', listenerPort: 4312, sessionId: 'timeout-session', agentToken: 'tok', packServers: [] });
  assert.ok(codexLaunch.args.includes(`mcp_servers.glimmervoid.tool_timeout_sec=${MCP_TOOL_TIMEOUT_SECONDS}`), 'codex PTY sets tool_timeout_sec');

  const antigravityPlugin = renderAntigravityPlugin(['relay'], ['node', 'mcp-bridge.js'], []);
  const antigravityConfig = JSON.parse(antigravityPlugin?.['mcp_config.json'] ?? '{}') as { mcpServers?: { glimmervoid?: { command?: string; args?: string[] } } };
  assert.deepEqual(antigravityConfig.mcpServers?.glimmervoid, { command: 'node', args: ['mcp-bridge.js'] }, 'antigravity PTY routes glimmervoid MCP through stdio-bridge which enforces MCP_TOOL_TIMEOUT_SECONDS');
});
