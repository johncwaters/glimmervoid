import './helpers/isolate-home.ts';
import childProcess from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { format } from 'node:util';
import type { Server } from 'node:http';

import { createBackend } from '../server/backend/backend.ts';
import { glimmervoidHomeDir } from '../server/config-store.ts';
import { glimmervoidStateRoot } from '../server/glimmervoid-state.ts';
import { execFileAsync } from '../server/child-process-safe.ts';
import { resolveFnoxPath, selfLaunch } from '../server/runtime-paths.ts';
import { mcpCredentialFor } from '../mcp/core/credentials.ts';
import { maskSecrets, SECRET_MASK } from '../shared/secret-patterns.ts';
import { hasGit, git } from './helpers/git-fixture.ts';
import { dashboardClient, openDataRecordingSocket, openRecordingSocket, waitForMessage } from './helpers/dashboard-ws.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import type { Backend } from './helpers/lanes.ts';
import { agentIngressBase, settleBackendShutdown } from './helpers/lanes.ts';
import { waitFor } from './helpers/wait-for.ts';

const SESSION_ID = 'secrets-canary-session';
const CANARY_VALUE = 'zq81-plain-canary-value';
const CANARY_MARKER = 'canary-marker-before-value';

const cannotRunFakeOp = process.platform === 'win32' || !fs.existsSync(resolveFnoxPath());
const FAKE_OP_SCRIPT = `#!/bin/sh
printf '%s' '${CANARY_VALUE}'
`;

interface CanaryBackend {
  tmpDir: string;
  fakeBin: string;
  projectDir: string;
  server: Server;
  backend: Backend;
  base: string;
}

async function bootCanaryBackend(vault: Record<string, string> = { manager: '1password', lookIn: 'Agents' }): Promise<CanaryBackend> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-canary-'));
  const projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  git(['init', '-q'], projectDir);
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-canary-op-'));
  fs.writeFileSync(path.join(fakeBin, 'op'), FAKE_OP_SCRIPT, { mode: 0o755 });
  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`;
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projects: [{ id: SESSION_ID, name: 'secrets canary', path: projectDir }],
    repoRoots: [],
    autoResume: false,
    vault,
    secrets: { byProject: { [projectDir]: { CANARY_KEY: { isAllowed: true }, REFUSED_KEY: { isAllowed: false } } } },
  }, null, 2), 'utf8');
  process.env.GLIMMERVOID_CONFIG = configPath;
  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);
  return { tmpDir, fakeBin, projectDir, server, backend, base: await agentIngressBase(backend) };
}

async function runNeedCli(context: CanaryBackend, names: readonly string[]): Promise<{ exitCode: number; output: string }> {
  const session = context.backend.getSession(SESSION_ID);
  assert.ok(session?.agentToken, 'the session was minted an agent token');
  const agentUrl = `${context.base}/agent/${SESSION_ID}?t=${encodeURIComponent(session.agentToken)}`;
  const [launcherPath, ...launchArguments] = selfLaunch('cli');
  const run = execFileAsync(launcherPath, [...launchArguments, 'need', ...names], { env: { ...process.env, GLIMMERVOID_AGENT_URL: agentUrl }, encoding: 'utf8' });
  return run.then(
    ({ stdout, stderr }) => ({ exitCode: 0, output: `${stdout}${stderr}` }),
    (error: { code?: unknown; stdout?: unknown; stderr?: unknown }) => ({ exitCode: typeof error.code === 'number' ? error.code : -1, output: `${String(error.stdout ?? '')}${String(error.stderr ?? '')}` }),
  );
}

async function verifyVaultCommand(context: CanaryBackend, name: string): Promise<void> {
  const session = context.backend.getSession(SESSION_ID);
  assert.ok(session?.agentToken);
  const [launcher, ...args] = selfLaunch('cli');
  const env = { ...process.env, GLIMMERVOID_AGENT_URL: `${context.base}/agent/${SESSION_ID}?t=${encodeURIComponent(session.agentToken)}` };
  const report = `process.stdout.write(process.env.${name}); process.stderr.write(process.env.${name})`;
  const commandOutput = await execFileAsync(launcher, [...args, 'secrets', 'run', '--only', name, '--', launcher, '-e', report], { env, encoding: 'utf8', cwd: context.projectDir });
  assert.equal(commandOutput.stdout, SECRET_MASK);
  assert.equal(commandOutput.stderr, SECRET_MASK);
}

async function runNeedUntilSettled(context: CanaryBackend, names: readonly string[]): Promise<{ exitCode: number; output: string }> {
  const deadlineMs = Date.now() + 15_000;
  let attempt = await runNeedCli(context, names);
  while (attempt.exitCode === 30 && Date.now() < deadlineMs) attempt = await runNeedCli(context, names);
  return attempt;
}

async function submitPrompt(context: CanaryBackend, prompt: string): Promise<void> {
  const session = context.backend.getSession(SESSION_ID);
  const hookToken = session?._hooks.token();
  assert.ok(hookToken, 'hook injection minted a token');
  const reply = await fetch(`${context.base}/hook/${SESSION_ID}/UserPromptSubmit?t=${encodeURIComponent(hookToken)}`, {
    method: 'POST', body: JSON.stringify({ prompt }), headers: { 'content-type': 'application/json' },
  });
  assert.equal(reply.status, 200);
}

async function askNeedOverMcp(context: CanaryBackend, names: readonly string[]): Promise<string> {
  const session = context.backend.getSession(SESSION_ID);
  assert.ok(session?.agentToken, 'the session was minted an agent token');
  const reply = await fetch(`${context.base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      authorization: `Bearer ${mcpCredentialFor(SESSION_ID, session.agentToken)}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'secrets', arguments: { names } } }),
  });
  assert.equal(reply.status, 200);
  return reply.text();
}

function filesUnder(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function filesHoldingText(directories: readonly string[], text: string): string[] {
  return directories.flatMap(filesUnder).filter((file) => fs.readFileSync(file).includes(text));
}

test('a delivered canary reaches the selected command, never a trace, recording, MCP reply or need output', { skip: !hasGit() || cannotRunFakeOp }, async () => {
  assert.equal(maskSecrets(CANARY_VALUE), CANARY_VALUE, 'the canary has no secret shape, so only exact-value masking can hide it');
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  const previousPath = process.env.PATH;
  const context = await bootCanaryBackend();
  try {
    const session = context.backend.getSession(SESSION_ID);
    assert.ok(session, 'the boot loop created the configured session');
    session._hooks.inject();

    const delivered = await runNeedUntilSettled(context, ['CANARY_KEY']);
    assert.equal(delivered.exitCode, 0, delivered.output);
    assert.equal(JSON.parse(delivered.output).envFile, null);
    await verifyVaultCommand(context, 'CANARY_KEY');
    await submitPrompt(context, `${CANARY_MARKER}-${CANARY_VALUE}${CANARY_VALUE}`);
    assert.equal(session.name.startsWith(CANARY_MARKER), true, 'the prompt became the task title, its readable part kept');

    session.transition('user_start');
    session.transition('spawn_success', { spawnCwdExists: true });
    session.transition('first_output');
    const notifiedNotes: string[] = [];
    session.on('agent-attention', ({ note }: { note: string }) => notifiedNotes.push(note));
    const attentionReply = await fetch(`${context.base}/agent/${SESSION_ID}/attention`, {
      method: 'POST', body: JSON.stringify({ note: `${CANARY_MARKER} ${CANARY_VALUE}` }), headers: { 'content-type': 'application/json', authorization: `Bearer ${session.agentToken}` },
    });
    assert.equal(attentionReply.status, 200, 'the attention note was accepted');
    assert.deepEqual(notifiedNotes.map((note) => note.includes(CANARY_MARKER) && !note.includes(CANARY_VALUE)), [true], 'a value the agent repeats in a note is masked before the note is kept or notified');

    assert.equal((await runNeedCli(context, ['CANARY_KEY', 'UNSEEN_KEY'])).exitCode, 10, 'an unapproved name is pending');
    assert.equal((await runNeedCli(context, ['CANARY_KEY', 'REFUSED_KEY'])).exitCode, 20, 'a denied name outranks pending');

    const mcpReply = await askNeedOverMcp(context, ['CANARY_KEY']);
    assert.match(mcpReply, /delivered/);
    assert.equal(mcpReply.includes(CANARY_VALUE), false, 'the MCP reply carries no value');
    assert.equal(delivered.output.includes(CANARY_VALUE), false, 'need output carries no value');

    session._recorder?.writeHeader({ agent: 'claude', cols: 80, rows: 24 });
    session._recorder?.writeHook('PostToolUse', { tool_name: 'Bash', tool_response: { stdout: `${CANARY_MARKER} ${CANARY_VALUE}` } });
    session.emit('conversation-records', { records: [{ ts: Date.now(), uuid: 'canary-prompt', parentUuid: null, vendorSessionId: 'canary-vendor', kind: 'prompt', text: `${CANARY_MARKER} ${CANARY_VALUE}` }] });
    const sinkDirectories = [context.tmpDir, glimmervoidHomeDir()];
    await waitFor(() => filesHoldingText(sinkDirectories, CANARY_MARKER).length >= 2, 'the trace and the recording both wrote the printed line', 10_000);
    await waitFor(() => fs.readFileSync(path.join(context.tmpDir, 'config.json'), 'utf8').includes(CANARY_MARKER), 'config persisted the task title', 10_000);
    assert.equal(fs.readFileSync(path.join(context.tmpDir, 'config.json'), 'utf8').includes(CANARY_VALUE.slice(0, 7)), false, 'a value cut by the title length limit leaves no readable head');

    assert.deepEqual(filesHoldingText(sinkDirectories, CANARY_VALUE), [], 'no glimmervoid file holds the canary');
  } finally {
    await settleBackendShutdown(context.backend);
    context.server.closeAllConnections();
    await closeServer(context.server);
    fs.rmSync(context.tmpDir, { recursive: true, force: true });
    fs.rmSync(context.fakeBin, { recursive: true, force: true });
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    process.env.PATH = previousPath;
  }
});

const TYPED_VALUE = 'zq97-typed-made-up-marker';
const FAKE_FNOX_SCRIPT = `#!/bin/sh
folder="$(dirname "$0")"
case " $* " in
  *" set "*)
    value="$(cat)"
    printf '%s\n' "$value" >> "$folder/received"
    if [ -e "$folder/refuses" ]; then printf 'could not keep %s' "$value" >&2; exit 1; fi
    printf '%s' "$value" > "$folder/kept" ;;
  *" get "*)
    if [ ! -e "$folder/kept" ]; then printf 'fnox::secret::not_found' >&2; exit 1; fi
    if [ -e "$folder/echoes" ]; then printf 'cannot decode %s' "$(cat "$folder/kept")" >&2; : > "$folder/echoed"; exit 1; fi
    cat "$folder/kept" ;;
esac
`;

interface SentFrame {
  type: string;
  requestId?: string | null;
  ok?: boolean;
  error?: string | null;
  card?: { phase: string; missingNames: string[]; failure: { message: string; detail: string } | null } | null;
  requests?: Record<string, { phase: string }>;
}


test('a value typed into a secret request reaches the saver and selected command, never a frame, the log, a trace or a recording', { skip: !hasGit() || process.platform === 'win32' }, async (t) => {
  const previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  const previousPath = process.env.PATH;
  const logLines: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) t.mock.method(console, level, (...parts: unknown[]) => { logLines.push(format(...parts)); });
  const fakeFnoxFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-canary-fnox-'));
  const fakeFnox = path.join(fakeFnoxFolder, 'fnox');
  fs.writeFileSync(fakeFnox, FAKE_FNOX_SCRIPT, { mode: 0o755 });
  const spawnedArguments: string[] = [];
  const realSpawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (file: string, launchArguments: readonly string[], options: object) => {
    spawnedArguments.push(format(launchArguments, 'env' in options ? options.env : null));
    return realSpawn(file === resolveFnoxPath() ? fakeFnox : file, launchArguments, options);
  });
  const context = await bootCanaryBackend({ manager: 'age', lookIn: '' });
  try {
    const session = context.backend.getSession(SESSION_ID);
    assert.ok(session, 'the boot loop created the configured session');
    session._hooks.inject();
    const client = await dashboardClient(boundPort(context.server));
    const asking = await openRecordingSocket<SentFrame>(client);
    const terminal = await openDataRecordingSocket(client, `/terminals/${SESSION_ID}`);
    const decide = (requestId: string, value?: string) => asking.ws.send(JSON.stringify({ type: 'secret-decision', requestId, id: SESSION_ID, choice: 'allow-once', names: ['TYPED_KEY'], ...(value === undefined ? {} : { newValuesByName: { TYPED_KEY: value } }) }));
    const replyTo = (requestId: string) => waitForMessage(asking, (frame) => frame.requestId === requestId, `the reply to ${requestId}`);
    const cardShown = (matches: (card: SentFrame['card']) => boolean, label: string) => waitForMessage(asking, (frame) => frame.type === 'session-secret-request' && matches(frame.card), label);

    assert.match(await askNeedOverMcp(context, ['TYPED_KEY']), /pending/);
    await cardShown((card) => card?.missingNames.includes('TYPED_KEY') === true, 'the first card asks for the value');
    decide('allow-without-a-value');
    assert.equal((await replyTo('allow-without-a-value')).ok, false);

    decide('too-long', TYPED_VALUE.repeat(4000));
    assert.equal((await replyTo('too-long')).ok, false);
    await waitFor(() => logLines.some((line) => line.includes('Dropped invalid client message type="secret-decision"')), 'the log holds a line about the unreadable decision');

    fs.writeFileSync(path.join(fakeFnoxFolder, 'refuses'), '');
    decide('refused-save', TYPED_VALUE);
    const refusedSave = await replyTo('refused-save');
    assert.deepEqual([refusedSave.ok, refusedSave.error], [false, 'Could not save TYPED_KEY to the Glimmervoid vault.']);
    assert.ok(fs.readFileSync(path.join(fakeFnoxFolder, 'received'), 'utf8').includes(TYPED_VALUE), 'the saver was handed the value it echoed');
    fs.rmSync(path.join(fakeFnoxFolder, 'refuses'));

    fs.writeFileSync(path.join(fakeFnoxFolder, 'echoes'), '');
    decide('kept-save', TYPED_VALUE);
    assert.equal((await replyTo('kept-save')).ok, true);
    const failedCard = (await cardShown((card) => card?.failure?.message.includes('Could not read TYPED_KEY from the Glimmervoid vault') === true, 'the card of the failed read')).card;
    assert.ok(fs.existsSync(path.join(fakeFnoxFolder, 'echoed')), 'the reader printed the value');
    const later = await openRecordingSocket<SentFrame>(client);
    const snapshot = await waitForMessage(later, (frame) => frame.type === 'secret-requests-snapshot', 'the snapshot a later socket gets');
    assert.equal(snapshot.requests?.[SESSION_ID]?.phase, 'failed', 'the snapshot holds the failed card');
    const needReply = await askNeedOverMcp(context, ['TYPED_KEY']);
    assert.deepEqual([failedCard, snapshot, needReply].map((shown) => JSON.stringify(shown).includes(TYPED_VALUE)), [false, false, false], 'the failed read shows the value on no card, in no snapshot and in no MCP reply');
    fs.rmSync(path.join(fakeFnoxFolder, 'echoes'));
    decide('read-again');
    assert.equal((await replyTo('read-again')).ok, true);
    await waitForMessage(later, (frame) => frame.type === 'session-secret-request' && frame.card === null, 'the card leaving after the delivery');

    const approved = await runNeedCli(context, ['TYPED_KEY']);
    assert.equal(approved.exitCode, 0);
    assert.ok(!approved.output.includes(TYPED_VALUE));
    await verifyVaultCommand(context, 'TYPED_KEY');
    const savesBeforeTheResend = fs.readFileSync(path.join(fakeFnoxFolder, 'received'), 'utf8');
    later.ws.send(JSON.stringify({ type: 'secret-decision', requestId: 'kept-save', resent: true, madeAgoMs: 0, id: SESSION_ID, choice: 'allow-once', names: ['TYPED_KEY'], newValuesByName: { TYPED_KEY: TYPED_VALUE } }));
    assert.equal((await waitForMessage(later, (frame) => frame.requestId === 'kept-save', 'the replayed reply')).ok, true);
    assert.equal(fs.readFileSync(path.join(fakeFnoxFolder, 'received'), 'utf8'), savesBeforeTheResend, 'the resend was answered from the ledger');

    session._recorder?.writeHeader({ agent: 'claude', cols: 80, rows: 24 });
    session._recorder?.writeHook('PostToolUse', { tool_name: 'Bash', tool_response: { stdout: `${CANARY_MARKER} ${TYPED_VALUE}` } });
    session.emit('conversation-records', { records: [{ ts: Date.now(), uuid: 'typed-prompt', parentUuid: null, vendorSessionId: 'typed-vendor', kind: 'prompt', text: `${CANARY_MARKER} ${TYPED_VALUE}` }] });
    const sinkDirectories = [context.tmpDir, glimmervoidHomeDir()];
    const markedFiles = () => filesHoldingText(sinkDirectories, CANARY_MARKER).map((file) => path.relative(glimmervoidStateRoot(), file).split(path.sep)[0]);
    await waitFor(() => new Set(markedFiles()).size >= 2, 'the trace and the recording both wrote the printed line', 10_000);

    const ageStoreFile = filesUnder(glimmervoidHomeDir()).find((file) => fs.readFileSync(file, 'utf8').includes('[providers'));
    assert.ok(ageStoreFile, 'the save created the age store');
    assert.deepEqual(filesHoldingText(sinkDirectories, TYPED_VALUE), [], 'no glimmervoid file holds the typed value');
    assert.equal(JSON.stringify([asking.received, later.received, terminal.frames]).includes(TYPED_VALUE), false, 'no frame any socket received holds the typed value');
    assert.equal(logLines.some((line) => line.includes(TYPED_VALUE)), false, 'no log line holds the typed value');
    assert.equal(spawnedArguments.some((line) => line.includes(TYPED_VALUE)), false, 'the broker never forwards the typed value through its own subprocess arguments or environment');
  } finally {
    await settleBackendShutdown(context.backend);
    context.server.closeAllConnections();
    await closeServer(context.server);
    fs.rmSync(context.tmpDir, { recursive: true, force: true });
    fs.rmSync(context.fakeBin, { recursive: true, force: true });
    fs.rmSync(fakeFnoxFolder, { recursive: true, force: true });
    if (previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfigPath;
    process.env.PATH = previousPath;
  }
});
