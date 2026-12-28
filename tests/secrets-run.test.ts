import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import type { TestContext } from 'node:test';

import { SECRET_MASK } from '../shared/secret-patterns.ts';
import { createOutputMask } from '../server/secrets/output-mask.ts';
import { parseAgentVerb } from '../server/core/agent-api-core.ts';
import { selfLaunch, stableLauncherPath } from '../server/runtime-paths.ts';
import { createSecretsBroker } from '../server/secrets/secrets-broker.ts';
import { AgentSecretsRequest } from '../shared/contracts/secrets.ts';
import { AGENT_URL_ENV } from '../shared/contracts/session.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { waitFor } from './helpers/wait-for.ts';

const session = { id: 'scoped-command', project: 'test', cwd: 'project' };
const token = 'scoped-value-123';

function vault() {
  const reads: string[] = [];
  let config: unknown = { byProject: { test: { TOKEN: { isAllowed: true }, OTHER: { isAllowed: true }, DENIED: { isAllowed: false }, MISSING: { isAllowed: true } } } };
  const broker = createSecretsBroker({
    currentSource: () => ({ manager: '1password', lookIn: 'fixture' }),
    readSecrets: () => config,
    writeSecrets: async (mutate) => { config = mutate(config); return true; },
    readSecret: async (_source, name) => {
      reads.push(name);
      if (name === 'MISSING') return { failure: { kind: 'not-found', message: 'missing', detail: '' } };
      return { value: name === 'TOKEN' ? token : 'second-value' };
    },
  });
  return { broker, reads };
}

async function runner(context: TestContext, answer: (body: AgentSecretsRequest) => Promise<unknown>) {
  const failures: unknown[] = [];
  const server = http.createServer((request, response) => {
    text(request).then(async (body) => {
      const parsed = AgentSecretsRequest.parse(JSON.parse(body));
      const route = request.url?.split('/').at(-1) ?? '';
      assert.equal(route, 'command-secrets');
      assert.deepEqual(parseAgentVerb(route, parsed), { ok: true, verb: 'secrets', request: parsed });
      response.end(JSON.stringify(await answer(parsed)));
    }).catch((error: unknown) => {
      failures.push(error);
      response.writeHead(500).end();
    });
  });
  const port = await listenOnLoopback(server);
  context.after(async () => {
    await closeServer(server);
    assert.deepEqual(failures, []);
  });
  const [launcher, ...args] = selfLaunch('cli');
  assert.ok(launcher);
  const endpoint = `http://127.0.0.1:${port}/agent/${session.id}?t=synthetic`;
  const run = async (flags: string[], script: string) => {
    const child = spawn(launcher, [...args, 'secrets', 'run', ...flags, '--', stableLauncherPath(), '-e', script], {
      env: { ...process.env, [AGENT_URL_ENV]: endpoint, OTHER: 'inherited', LC_TOKEN: 'inherited', TOKEN: 'stale' },
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    await once(child, 'close');
    return { code: child.exitCode, stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks).toString() };
  };
  return { run, endpoint };
}

test('one Ctrl-C to the terminal reaches a command under secrets run once, so it can stop cleanly', { skip: process.platform === 'win32' }, async (testContext) => {
  const { endpoint } = await runner(testContext, async () => ({ ok: true, commandStatus: 'delivered', valuesByName: { TOKEN: token }, missingNames: [] }));
  const countInterrupts = "let interrupts = 0; process.on('SIGINT', () => { interrupts += 1; if (interrupts > 1) process.exit(130); setTimeout(() => process.exit(0), 300); }); console.log('ready'); setInterval(() => {}, 1000);";
  const [launcher, ...args] = selfLaunch('cli');
  const wrapper = spawn(launcher, [...args, 'secrets', 'run', '--only', 'TOKEN', '--', stableLauncherPath(), '-e', countInterrupts], {
    detached: true,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, [AGENT_URL_ENV]: endpoint },
  });
  testContext.after(() => {
    if (!wrapper.pid) return;
    try { process.kill(-wrapper.pid, 'SIGKILL'); } catch (error) { assert.ok(error instanceof Error && 'code' in error && error.code === 'ESRCH'); }
  });
  const readyChunk: unknown = (await once(wrapper.stdout, 'data'))[0];
  assert.ok(Buffer.isBuffer(readyChunk));
  assert.match(readyChunk.toString(), /ready/);
  assert.ok(wrapper.pid);
  process.kill(-wrapper.pid, 'SIGINT');
  await once(wrapper, 'exit');
  assert.equal(wrapper.exitCode, 0, 'the command got one SIGINT and exited on its own');
});

test('only reads requested keys and removes unrelated credentials from the command environment', async (context) => {
  const { broker, reads } = vault();
  await broker.need(session, ['TOKEN', 'OTHER']);
  const { run } = await runner(context, ({ only }) => broker.envFor(session, only));
  const commandOutput = await run(['--only', 'TOKEN'], `const e = process.env; console.log(JSON.stringify([e.TOKEN === '${token}', e.OTHER, e.LC_TOKEN, e.GLIMMERVOID_AGENT_URL, !!e.PATH])); process.exitCode = 7;`);
  assert.equal(commandOutput.code, 7, commandOutput.stderr);
  assert.deepEqual(JSON.parse(commandOutput.stdout.toString()), [true, null, null, null, true]);
  assert.deepEqual(reads, ['TOKEN', 'OTHER', 'TOKEN']);
  assert.deepEqual(broker.deliveredValuesOf(session.id), [token, 'second-value']);
});

test('a command cannot add to the approved set or use revoked keys, including during a read', async () => {
  let isAllowed = true;
  let reads = 0;
  const broker = createSecretsBroker({
    readSecrets: () => ({ byProject: { test: { TOKEN: { isAllowed } } } }),
    writeSecrets: async () => false,
    readSecret: async () => {
      if (++reads === 2) isAllowed = false;
      return { value: token };
    },
    currentSource: () => ({ manager: 'age' }),
    listAgeFileNames: async () => ['TOKEN'],
  });
  await broker.need(session, ['TOKEN']);
  assert.deepEqual((await broker.envFor(session, ['TOKEN', 'NEW'])).valuesByName, {});
  assert.deepEqual((await broker.envFor(session, ['TOKEN'])).valuesByName, {});
  assert.equal(reads, 2);
  assert.equal((await broker.envFor(session, ['TOKEN'])).commandStatus, 'denied');
});

test('revoking a project key clears unused grants without affecting another project', async () => {
  const { broker } = vault();
  const other = { ...session, project: 'another', id: 'other-session' };
  for (const target of [session, other]) {
    await broker.need(target, ['NEW']);
    await broker.decide({ id: target.id, choice: 'allow-once', names: ['NEW'] });
    await waitFor(() => !broker.requestsSnapshot()[target.id], 'approved');
  }
  const anotherSession = { ...session, id: 'second-session' };
  await broker.need(anotherSession, ['NEW']);
  await broker.decide({ id: anotherSession.id, choice: 'allow-always', names: ['NEW'] });
  await waitFor(() => !broker.requestsSnapshot()[anotherSession.id], 'project approved');
  assert.equal((await broker.envFor({ ...session, project: other.project }, ['NEW'])).commandStatus, 'failed');
  await broker.revoke({ project: session.project, name: 'NEW' });
  assert.equal((await broker.envFor(session, ['NEW'])).commandStatus, 'failed');
  assert.equal((await broker.envFor(anotherSession, ['NEW'])).commandStatus, 'failed');
  assert.equal((await broker.envFor(other, ['NEW'])).commandStatus, 'delivered');
  assert.equal((await broker.envFor(other, ['NEW'])).commandStatus, 'failed');
});

test('invalid requests, denials, missing keys and legacy replies never launch a partial command', async (context) => {
  const { broker, reads } = vault();
  await broker.need(session, ['TOKEN', 'MISSING']);
  let requests = 0;
  const { run } = await runner(context, async ({ only }) => {
    requests += 1;
    if (only.includes('OLD')) return { ok: true, valuesByName: { OLD: token }, missingNames: [] };
    if (only.includes('EXTRA')) return { ok: true, commandStatus: 'delivered', valuesByName: { EXTRA: token, OTHER: token }, missingNames: [] };
    if (only.includes('MALFORMED')) return { ok: false, error: token, valuesByName: {} };
    return broker.envFor(session, only);
  });
  assert.equal(parseAgentVerb('command-secrets', {}).ok, false);
  for (const only of [[], ['TOKEN', 'TOKEN'], ['GLIMMERVOID_PACK_A__KEY'], ['bad'], [''], Array.from({ length: 33 }, (_, index) => `KEY${index}`)]) {
    assert.equal(parseAgentVerb('command-secrets', { only }).ok, false);
  }
  const implicit = await run([], "console.log('launched')");
  assert.equal(implicit.code, 1);
  assert.equal(implicit.stdout.length, 0);
  assert.match(implicit.stderr, /--only/);
  for (const [names, expected] of [['TOKEN,', 1], ['TOKEN,DENIED', 20], ['TOKEN,MISSING', 1], ['OLD', 1], ['EXTRA', 1], ['MALFORMED', 1]] as const) {
    const commandOutput = await run(['--only', names], "console.log('launched')");
    assert.equal(commandOutput.code, expected, commandOutput.stderr);
    assert.equal(commandOutput.stdout.length, 0);
    assert.ok(!commandOutput.stderr.includes(token));
  }
  assert.equal(requests, 5);
  assert.deepEqual(reads, ['TOKEN', 'MISSING']);
  assert.deepEqual(broker.deliveredValuesOf(session.id), [token]);
});

test('a rejected key is withheld until the replacement is approved', async () => {
  const { broker } = vault();
  await broker.need(session, ['TOKEN']);
  const waiting = broker.needWithin(session, ['TOKEN'], null, 2000, ['TOKEN']);
  await waitFor(() => broker.requestsSnapshot()[session.id]?.rejectedNames.includes('TOKEN') === true, 'replacement request');
  assert.equal((await broker.envFor(session, ['TOKEN'])).commandStatus, 'failed');
  await broker.decide({ id: session.id, choice: 'allow-always', names: ['TOKEN'] });
  assert.equal((await waiting).results[0]?.status, 'delivered');
});

test('missing source stays explicit and a command can use a vault value with every quote', async () => {
  let isSelected = false;
  let saved = '';
  const broker = createSecretsBroker({
    currentSource: () => isSelected ? { manager: 'age' } : null,
    readSecrets: () => ({}),
    writeSecrets: async () => true,
    saveToAgeFile: async (_name, value) => { saved = value; return null; },
    readSecret: async () => ({ value: saved }),
  });
  const names = ['NEW'];
  assert.equal((await broker.need(session, names)).results[0]?.status, 'no-source');
  assert.equal((await broker.envFor(session, names)).commandStatus, 'no-source');
  isSelected = true;
  broker.refreshCards();
  assert.deepEqual(broker.requestsSnapshot()[session.id]?.missingNames, names);
  const mixed = String.fromCharCode(39, 34, 96);
  assert.equal(await broker.decide({ id: session.id, choice: 'allow-once', names, newValuesByName: { NEW: mixed } }), null);
  await waitFor(() => !broker.requestsSnapshot()[session.id], 'approval');
  assert.deepEqual((await broker.envFor(session, names)).valuesByName, { NEW: mixed });
});

test('masked pipes keep non-secret bytes and cover short, overlapping, split and nested matches', () => {
  const values = ['ab', 'abcdef', 'efghi', 'xyz', 'mü', 'first\nsecond'];
  const input = Buffer.concat([Buffer.from([0xff, 0]), Buffer.from('abcdefghi / xyz / mü / first\nsecond / ab / x')]);
  const expected = Buffer.concat([Buffer.from([0xff, 0]), Buffer.from([SECRET_MASK, SECRET_MASK, SECRET_MASK, SECRET_MASK, SECRET_MASK, 'x'].join(' / '))]);
  for (let step = 1; step <= input.length; step += 1) {
    const mask = createOutputMask(values);
    const chunks: Buffer[] = [];
    for (let i = 0; i < input.length; i += step) chunks.push(mask.write(input.subarray(i, i + step)));
    chunks.push(mask.end());
    assert.deepEqual(Buffer.concat(chunks), expected);
  }
});

test('piped command output masks both streams independently, including delayed writes and final bytes', async (context) => {
  const { broker } = vault();
  await broker.need(session, ['TOKEN', 'OTHER']);
  const { run } = await runner(context, ({ only }) => broker.envFor(session, only));
  const commandOutput = await run(['--only', 'TOKEN'], `
    const value = process.env.TOKEN;
    process.stdout.write('out ' + value.slice(0, 5));
    process.stderr.write('err ' + value.slice(0, 3));
    setTimeout(() => {
      process.stdout.write(value.slice(5) + 'x'.repeat(150000) + value);
      process.stderr.write(value.slice(3) + ' end');
      process.exitCode = 17;
    }, 20);
  `);
  assert.equal(commandOutput.code, 17);
  assert.equal(commandOutput.stderr, `err ${SECRET_MASK} end`);
  assert.equal(commandOutput.stdout.toString(), `out ${SECRET_MASK}${'x'.repeat(150000)}${SECRET_MASK}`);
});

test('binary mode preserves only stdout', async (context) => {
  const { run } = await runner(context, async () => ({ ok: true, commandStatus: 'delivered', valuesByName: { TOKEN: token }, missingNames: [] }));
  const script = "process.stdout.write(Buffer.from([0xff, 0])); process.stdout.write(process.env.TOKEN); process.stderr.write(process.env.TOKEN)";
  for (const isBinary of [false, true]) {
    const commandOutput = await run(['--only', 'TOKEN', ...(isBinary ? ['--binary'] : [])], script);
    assert.equal(commandOutput.code, 0);
    assert.deepEqual(commandOutput.stdout, Buffer.concat([Buffer.from([0xff, 0]), Buffer.from(isBinary ? token : SECRET_MASK)]));
    assert.equal(commandOutput.stderr, SECRET_MASK);
  }
});

test('closing downstream stdout early exits cleanly without write EPIPE', async (context) => {
  const server = http.createServer((_request, response) => {
    response.end(JSON.stringify({ ok: true, commandStatus: 'delivered', valuesByName: { TOKEN: token }, missingNames: [] }));
  });
  const port = await listenOnLoopback(server);
  context.after(() => closeServer(server));
  const [launcher, ...args] = selfLaunch('cli');
  assert.ok(launcher);
  const childScript = 'process.stdout.on("error", () => process.exit(0)); for (let i = 0; i < 50000; i++) process.stdout.write("line " + i + " " + process.env.TOKEN + "\\n");';
  const child = spawn(launcher, [...args, 'secrets', 'run', '--only', 'TOKEN', '--', stableLauncherPath(), '-e', childScript], {
    env: { ...process.env, [AGENT_URL_ENV]: `http://127.0.0.1:${port}/agent/${session.id}?t=synthetic` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.stdout.once('data', () => child.stdout.destroy());
  await once(child, 'close');
  assert.equal(child.exitCode, 0);
  assert.equal(stderr, '');
});

test('a failed envFor vault read leaves an unrelated pending secret card asking', async () => {
  let shouldFailToken = false;
  let config: unknown = { byProject: { test: { TOKEN: { isAllowed: true } } } };
  const broker = createSecretsBroker({
    currentSource: () => ({ manager: '1password', lookIn: 'fixture' }),
    readSecrets: () => config,
    writeSecrets: async (mutate) => { config = mutate(config); return true; },
    readSecret: async (_source, name) => shouldFailToken
      ? { failure: { kind: 'unavailable', message: `${name} read failed`, detail: 'locked' } }
      : { value: `val-${name}` },
  });
  await broker.need(session, ['TOKEN']);
  await broker.need(session, ['OTHER'], 'need other secret');
  assert.equal(broker.requestsSnapshot()[session.id]?.phase, 'asking');
  shouldFailToken = true;
  const reply = await broker.envFor(session, ['TOKEN']);
  assert.equal(reply.commandStatus, 'failed');
  assert.deepEqual(broker.requestsSnapshot()[session.id], {
    names: ['OTHER'],
    reason: 'need other secret',
    phase: 'asking',
    readingName: null,
    missingNames: [],
    rejectedNames: [],
    from: '1Password, vault fixture',
    failure: null,
  });
});

test('project approval survives restart, vault updates apply on next launch, and existing files stay untouched', async (context) => {
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-vault-worktree-'));
  context.after(() => fs.rmSync(worktreeDir, { recursive: true, force: true }));
  const scopedSession = { id: 'restart-session', project: worktreeDir, cwd: worktreeDir };
  const otherSession = { ...scopedSession, id: 'another-session' };
  let savedSecrets: unknown = {};
  const valueByName: Record<string, string> = { KEY: 'original' };
  const createBroker = () => createSecretsBroker({
    currentSource: () => ({ manager: 'age' }),
    readSecrets: () => savedSecrets,
    writeSecrets: async (mutate) => { savedSecrets = mutate(savedSecrets); return true; },
    readSecret: async (_source, name) => ({ value: valueByName[name] ?? '' }),
    saveToAgeFile: async (name, value) => { valueByName[name] = value; return null; },
    listAgeFileNames: async () => Object.keys(valueByName),
  });
  const firstBroker = createBroker();
  await firstBroker.need(scopedSession, ['KEY']);
  await firstBroker.decide({ id: scopedSession.id, choice: 'allow-always', names: ['KEY'] });
  await waitFor(() => !firstBroker.requestsSnapshot()[scopedSession.id], 'approved');
  assert.deepEqual(fs.readdirSync(worktreeDir), []);
  const envFilePath = path.join(worktreeDir, '.env.local');
  const previousContent = 'KEY=old-copy\r\nOTHER=local-setting\r\n';
  fs.writeFileSync(envFilePath, previousContent);

  const restartedBroker = createBroker();
  assert.equal((await restartedBroker.envFor(scopedSession, ['KEY'])).commandStatus, 'failed');
  const needReply = await restartedBroker.need(scopedSession, ['KEY']);
  assert.equal(needReply.envFile, null);
  assert.equal(needReply.results[0]?.status, 'delivered');
  assert.equal(await restartedBroker.updateAgeFileValue({ name: 'KEY', value: ' rotated ' }), null);
  assert.equal((await restartedBroker.envFor(otherSession, ['KEY'])).commandStatus, 'failed');
  assert.deepEqual((await restartedBroker.envFor(scopedSession, ['KEY'])).valuesByName, { KEY: 'rotated' });
  assert.deepEqual(restartedBroker.deliveredValuesOf(scopedSession.id), ['original', 'rotated']);
  await restartedBroker.revoke({ project: scopedSession.project, name: 'KEY' });
  assert.equal((await restartedBroker.envFor(scopedSession, ['KEY'])).commandStatus, 'failed');
  assert.equal((await restartedBroker.need(scopedSession, ['KEY'])).results[0]?.status, 'pending');
  restartedBroker.forgetSession(scopedSession.id);
  assert.deepEqual(restartedBroker.deliveredValuesOf(scopedSession.id), []);
  assert.equal(fs.readFileSync(envFilePath, 'utf8'), previousContent);
  assert.deepEqual(fs.readdirSync(worktreeDir), ['.env.local']);
});
