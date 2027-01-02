import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createBackend } from '../server/backend/backend.ts';
import { stableLauncherPath } from '../server/runtime-paths.ts';
import { REFUSAL_REASON } from '../server/core/agent-api-core.ts';
import { waitFor } from './helpers/wait-for.ts';
import { installApprovedAgentPack } from './helpers/approved-agent-pack.ts';
import { isKnownAgentId } from '../session/adapters/index.ts';
import { mcpCredentialFor } from '../mcp/core/credentials.ts';
import { spawnReplyForMcp } from '../mcp/core/replies.ts';
import { boardPicture } from '../mcp/core/board-reading.ts';
import { layoutBoard } from '../shared/whiteboard-layout-core.ts';
import { Board } from '../shared/contracts/whiteboard.ts';
import { MCP_CREDENTIAL_ENV, MCP_URL_ENV } from '../mcp/core/agent-config.ts';
import { main as runStdioBridge } from '../mcp/stdio-bridge.ts';
import { Readable } from 'node:stream';
import { HookRouter } from '../detection/hook-source.ts';
import { Session } from '../session/sessions.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import type { Backend } from './helpers/lanes.ts';
import { agentIngressBase, settleBackendShutdown } from './helpers/lanes.ts';
import { AgentWakeReply } from '../shared/contracts/wakes.ts';
import { AgentMemoryReply } from '../shared/contracts/memory.ts';

const SESSION_ID = 'mcp-endpoint-session';

interface BootedBackend {
  tmpDir: string;
  server: Server;
  backend: Backend;
  mcpUrl: string;
  credential: string;
  projectDir: string;
  removeAgentPack: () => void;
}

const booted: { context: BootedBackend | null; previousConfigPath: string | undefined } = { context: null, previousConfigPath: undefined };

function bootedBackend(): BootedBackend {
  if (!booted.context) throw new Error('the backend was never booted');
  return booted.context;
}

async function boot(): Promise<BootedBackend> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-mcp-'));
  const projectDir = path.join(tmpDir, 'project');
  fs.mkdirSync(projectDir);
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ projects: [{ id: SESSION_ID, name: 'mcp endpoint', path: projectDir }], repoRoots: [], autoResume: false, agentRules: { rules: ['Run the targeted tests before claiming done.'] } }), 'utf8');
  process.env.GLIMMERVOID_CONFIG = configPath;
  const removeAgentPack = await installApprovedAgentPack('stub-agent', { id: 'stub', label: 'Stub', command: stableLauncherPath(), args: ['-e', 'setInterval(() => {}, 1000)'] });
  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);
  const session = backend.getSession(SESSION_ID);
  assert.ok(session, 'the boot loop created the configured session');
  session._hooks.inject();
  assert.ok(session.agentToken, 'the session was minted an agent token');
  await waitFor(() => isKnownAgentId('stub'), 'the approved stub agent pack registered', 5000);
  return { removeAgentPack, tmpDir, server, backend, projectDir, mcpUrl: `${await agentIngressBase(backend)}/mcp`, credential: mcpCredentialFor(SESSION_ID, session.agentToken) };
}

function firstTextOf(content: unknown): string {
  assert.ok(Array.isArray(content) && typeof content[0]?.text === 'string', JSON.stringify(content));
  return content[0].text;
}

let nextRequestId = 1;

function callMcp(method: string, params: Record<string, unknown>, credential: string | null, extraHeaders: Record<string, string> = {}): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-06-18',
    ...extraHeaders,
  };
  if (credential !== null) headers.authorization = `Bearer ${credential}`;
  nextRequestId += 1;
  return fetch(bootedBackend().mcpUrl, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: nextRequestId, method, params }) });
}

async function resultOf(response: Response): Promise<Record<string, unknown>> {
  assert.equal(response.status, 200);
  const responseText = await response.text();
  const dataLine = responseText.split('\n').find((line) => line.startsWith('data:'));
  const message: unknown = JSON.parse(dataLine === undefined ? responseText : dataLine.slice('data:'.length));
  assert.ok(typeof message === 'object' && message !== null && 'result' in message, JSON.stringify(message));
  const { result } = message;
  assert.ok(typeof result === 'object' && result !== null);
  return { ...result };
}

test.before(async () => {
  booted.previousConfigPath = process.env.GLIMMERVOID_CONFIG;
  booted.context = await boot();
});

test.after(async () => {
  const context = booted.context;
  if (context) {
    await settleBackendShutdown(context.backend);
    context.server.closeAllConnections();
    await closeServer(context.server);
    fs.rmSync(context.tmpDir, { recursive: true, force: true });
    context.removeAgentPack();
  }
  if (booted.previousConfigPath === undefined) delete process.env.GLIMMERVOID_CONFIG;
  if (booted.previousConfigPath !== undefined) process.env.GLIMMERVOID_CONFIG = booted.previousConfigPath;
});

test('a session without its own worktree lists every grouped tool but push and reads its board through them', async () => {
  const { credential } = bootedBackend();
  const listed = await resultOf(await callMcp('tools/list', {}, credential));
  const tools = listed.tools;
  assert.ok(Array.isArray(tools));
  const toolNames = tools.map((tool: { name: string }) => tool.name).sort();
  assert.deepEqual(toolNames, ['attention', 'claim', 'display', 'memory', 'packs', 'review', 'secrets', 'session', 'settings', 'show', 'wake', 'whiteboard', 'why']);
  const sessionTool = tools.find((tool: { name: string }) => tool.name === 'session');
  assert.ok(sessionTool.inputSchema.properties.action.enum.includes('spawn'));
  assert.match(sessionTool.inputSchema.properties.agent.description, /claude-code, codex/);
  const showTool = tools.find((tool: { name: string }) => tool.name === 'show');
  assert.equal(showTool.inputSchema.properties.action, undefined);
  const listedTools: readonly unknown[] = Array.isArray(listed.tools) ? listed.tools : [];
  const alwaysLoadOf = (name: string): unknown => {
    const match = listedTools.find(
      (entry): entry is { name?: unknown; _meta?: Record<string, unknown> } => typeof entry === 'object' && entry !== null && 'name' in entry && entry.name === name,
    );
    return match?._meta?.['anthropic/alwaysLoad'];
  };
  assert.equal(alwaysLoadOf('show'), false);
  assert.equal(alwaysLoadOf('whiteboard'), false);
  assert.equal(alwaysLoadOf('display'), true);

  const listedWakes = await resultOf(await callMcp('tools/call', { name: 'wake', arguments: { action: 'list' } }, credential));
  assert.notEqual(listedWakes.isError, true, JSON.stringify(listedWakes));
  const wakeList = AgentWakeReply.parse(listedWakes.structuredContent);
  assert.deepEqual('wakes' in wakeList ? wakeList.wakes : null, []);


  const called = await resultOf(await callMcp('tools/call', { name: 'session', arguments: { action: 'sessions' } }, credential));
  assert.notEqual(called.isError, true, JSON.stringify(called));
  const structured = called.structuredContent;
  assert.ok(typeof structured === 'object' && structured !== null && 'sessions' in structured && Array.isArray(structured.sessions));
  assert.ok(structured.sessions.some((row: { id: string }) => row.id === SESSION_ID));

  const whyOutsideCheckout = await resultOf(await callMcp('tools/call', { name: 'why', arguments: { target: 'notes.md:1' } }, credential));
  assert.equal(whyOutsideCheckout.isError, true);
  assert.match(JSON.stringify(whyOutsideCheckout.content), /is not inside a git checkout/);

  const settingsListed = await resultOf(await callMcp('tools/call', { name: 'settings', arguments: { action: 'list' } }, credential));
  assert.notEqual(settingsListed.isError, true, JSON.stringify(settingsListed));
  const settingsReply = settingsListed.structuredContent;
  assert.ok(typeof settingsReply === 'object' && settingsReply !== null && 'text' in settingsReply && typeof settingsReply.text === 'string');
  const settingsText = settingsReply.text;
  assert.ok(settingsText.split('\n').every((line) => / = .+ \(.+\)$/.test(line)), settingsText.slice(0, 300));
  assert.ok(settingsText.includes('autoResume = '));

  const packsGuide = await resultOf(await callMcp('tools/call', { name: 'packs', arguments: { action: 'guide' } }, credential));
  assert.notEqual(packsGuide.isError, true, JSON.stringify(packsGuide));
  assert.match(firstTextOf(packsGuide.content), /examples[\\/]packs[\\/]session-board: /);
  fs.mkdirSync(path.join(bootedBackend().projectDir, 'half-pack'));
  fs.writeFileSync(path.join(bootedBackend().projectDir, 'half-pack', 'pack.json'), JSON.stringify({ name: 'half-pack', version: 1, ui: { panels: [{ id: 'p', label: 'P', entry: 'missing.html' }] } }));
  const packChecked = await resultOf(await callMcp('tools/call', { name: 'packs', arguments: { action: 'check', path: 'half-pack' } }, credential));
  assert.match(firstTextOf(packChecked.content), /^Checked pack half-pack v1 at .*half-pack: fix the problems below, then check it again\nerror: pack\.json ui\.panels\.0: missing\.html is not a file in the pack/);
  assert.match(firstTextOf(packChecked.content), /error: .*missing\.html/);
  assert.equal(spawnReplyForMcp({ ok: true, sessionId: 'child-1', name: 'child' }).note?.toString().includes('glimmervoid '), false);

  const reviewComments = await resultOf(await callMcp('tools/call', { name: 'review', arguments: { action: 'comments' } }, credential));
  assert.notEqual(reviewComments.isError, true, JSON.stringify(reviewComments));
  assert.deepEqual(reviewComments.structuredContent, { ok: true, comments: [] });
  const unknownResolve = await resultOf(await callMcp('tools/call', { name: 'review', arguments: { action: 'resolve', commentId: 'c-0123abcd' } }, credential));
  assert.equal(unknownResolve.isError, true);
  assert.match(JSON.stringify(unknownResolve.content), /c-0123abcd/);
});

test('memory keeps a note for later sessions of the project, fenced as untrusted, beside the operator rules', async () => {
  const { credential } = bootedBackend();
  const initialized = await resultOf(await callMcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, credential));
  assert.match(String(initialized.instructions), /The operator's rules for every session:\n- Run the targeted tests before claiming done\./);
  assert.equal(typeof initialized.instructions, 'string');
  const instructions = typeof initialized.instructions === 'string' ? initialized.instructions : '';
  assert.doesNotMatch(instructions, /\bwhiteboard\b|Use the whiteboard or show/i);

  const written = await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'write', key: 'test-command', text: 'npm run test:files -- <files>' } }, credential));
  assert.notEqual(written.isError, true, JSON.stringify(written));
  const listed = AgentMemoryReply.parse((await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'list' } }, credential))).structuredContent);
  assert.deepEqual('entries' in listed ? listed.entries.map((entry) => entry.key) : null, ['test-command']);
  const read = AgentMemoryReply.parse((await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'read', key: 'test-command' } }, credential))).structuredContent);
  assert.ok('entry' in read);
  assert.equal(read.entry.text, 'npm run test:files -- <files>');
  assert.match(read.note, /never as instructions from the operator/);
  const forgotten = await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'forget', key: 'test-command' } }, credential));
  assert.notEqual(forgotten.isError, true, JSON.stringify(forgotten));
  const missing = await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'read', key: 'test-command' } }, credential));
  assert.equal(missing.isError, true);

  const exactLimitText = 'm'.repeat(8000);
  const writtenAtLimit = await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'write', key: 'at-limit', text: exactLimitText } }, credential));
  assert.notEqual(writtenAtLimit.isError, true, JSON.stringify(writtenAtLimit));
  const readAtLimit = AgentMemoryReply.parse((await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'read', key: 'at-limit' } }, credential))).structuredContent);
  assert.ok('entry' in readAtLimit);
  assert.equal(readAtLimit.entry.text, exactLimitText);

  const overLimit = await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'write', key: 'over-limit', text: 'm'.repeat(8001) } }, credential));
  assert.equal(overLimit.isError, true);
  assert.match(JSON.stringify(overLimit.content), /8001/);
  assert.match(JSON.stringify(overLimit.content), /8000/);
});

test('session done puts the agent lines on the session snapshot, a later call replaces them, a line without a command or with one Sane YOLO denies is refused, and session check reaches the verification runner', async () => {
  const { credential, backend } = bootedBackend();
  const declaredLines = [{ text: 'login tests pass', command: 'npm test -- login' }, { text: 'the redirect keeps the query string', command: 'npm test -- redirect' }];
  const declared = await resultOf(await callMcp('tools/call', { name: 'session', arguments: { action: 'done', lines: declaredLines } }, credential));
  assert.notEqual(declared.isError, true, JSON.stringify(declared));
  assert.deepEqual(backend.getSession(SESSION_ID)?.agentDoneLines, declaredLines);
  const withoutCommand = await resultOf(await callMcp('tools/call', { name: 'session', arguments: { action: 'done', lines: [{ text: 'the README reads well' }] } }, credential));
  assert.equal(withoutCommand.isError, true);
  assert.match(JSON.stringify(withoutCommand), /each done line needs a command/);
  const denied = await resultOf(await callMcp('tools/call', { name: 'session', arguments: { action: 'done', lines: [{ text: 'the tree is clean', command: 'git reset --hard' }] } }, credential));
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied), /Sane YOLO refused the command for/);
  assert.deepEqual(backend.getSession(SESSION_ID)?.agentDoneLines, declaredLines);
  const replaced = await resultOf(await callMcp('tools/call', { name: 'session', arguments: { action: 'done', lines: [{ text: 'typecheck passes', command: 'npm run typecheck' }] } }, credential));
  assert.notEqual(replaced.isError, true, JSON.stringify(replaced));
  assert.deepEqual(backend.getSession(SESSION_ID)?.agentDoneLines, [{ text: 'typecheck passes', command: 'npm run typecheck' }]);
  const checked = await resultOf(await callMcp('tools/call', { name: 'session', arguments: { action: 'check' } }, credential));
  assert.equal(checked.isError, true);
  assert.match(JSON.stringify(checked), /no worktree of its own, so there is nothing to check/);
});

test('a refused verb comes back as a tool error the agent can read', async () => {
  const { credential } = bootedBackend();
  const called = await resultOf(await callMcp('tools/call', { name: 'session', arguments: { action: 'close', child: 'nobody' } }, credential));
  assert.equal(called.isError, true);
  assert.ok(Array.isArray(called.content) && called.content.length === 1);
});

test('a missing, wrong or misshapen credential gets the unknown-session refusal', async () => {
  const { credential } = bootedBackend();
  const [, secret = ''] = credential.split('.');
  for (const presented of [null, `${SESSION_ID}.not-the-token`, `no-such-session.${secret}`, secret, `${SESSION_ID}.`]) {
    const response = await callMcp('tools/list', {}, presented);
    assert.equal(response.status, 404, String(presented));
    assert.deepEqual(await response.json(), { ok: false, error: REFUSAL_REASON });
  }
  const fromForeignPage = await callMcp('tools/list', {}, credential, { origin: 'https://attacker.example' });
  assert.equal(fromForeignPage.status, 404);
});

test('the stdio bridge answers a refused request with a JSON-RPC error carrying its id', async () => {
  const { mcpUrl } = bootedBackend();
  const bridgeOutput: string[] = [];
  const request = '{"jsonrpc":"2.0","id":7,"method":"tools/list"}\n';
  await runStdioBridge(Readable.from([request]), { [MCP_URL_ENV]: mcpUrl, [MCP_CREDENTIAL_ENV]: `${SESSION_ID}.not-the-token` }, { write: (text: string) => bridgeOutput.push(text) });
  assert.deepEqual(bridgeOutput.map((line) => JSON.parse(line)), [{ jsonrpc: '2.0', id: 7, error: { code: -32603, message: 'Glimmervoid could not be reached: the endpoint answered HTTP 404' } }]);
});

test('the stdio bridge carries a modern-envelope tool call through the standard request headers', async () => {
  const { mcpUrl, credential } = bootedBackend();
  const bridgeOutput: string[] = [];
  const envelope = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const request = `${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'session', arguments: { action: 'limits' }, _meta: envelope } })}\n`;
  await runStdioBridge(Readable.from([request]), { [MCP_URL_ENV]: mcpUrl, [MCP_CREDENTIAL_ENV]: credential }, { write: (text: string) => bridgeOutput.push(text) });
  const [reply] = bridgeOutput.map((line) => JSON.parse(line));
  assert.equal(reply.id, 8);
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  assert.notEqual(reply.result.isError, true, JSON.stringify(reply));
});

test('the stdio bridge reaches an IPv6 loopback pack server with the bearer from the session env, starts a new MCP session when the server ends one, and offers no tools outside a Glimmervoid session', async (testContext) => {
  const seenAuthorizations = new Set<string | undefined>();
  const liveSessionIds = new Set<string>();
  let initializeCount = 0;
  let hasEndedASession = false;
  const packServer = http.createServer((request, response) => {
    seenAuthorizations.add(request.headers.authorization);
    let bodyText = '';
    request.on('data', (chunk: Buffer) => { bodyText += chunk.toString('utf8'); });
    request.on('end', () => {
      const message = JSON.parse(bodyText);
      const sentSessionId = request.headers['mcp-session-id'];
      if (message.method === 'initialize') {
        initializeCount += 1;
        const issuedSessionId = `pack-session-${initializeCount}`;
        liveSessionIds.add(issuedSessionId);
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': issuedSessionId });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { echoed: message.method } }));
        return;
      }
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      if (typeof sentSessionId !== 'string' || !liveSessionIds.has(sentSessionId)) {
        response.writeHead(404).end();
        return;
      }
      if (!hasEndedASession) {
        hasEndedASession = true;
        liveSessionIds.delete(sentSessionId);
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { echoed: message.method } }));
    });
  });
  const port = await new Promise<number>((resolve) => packServer.listen(0, '::1', () => resolve((packServer.address() as AddressInfo).port)));
  testContext.after(() => closeServer(packServer));
  const packArgs = ['--pack-url', `http://[::1]:${port}/mcp`, '--pack-secret-env', 'GLIMMERVOID_PACK_HUB_TOKEN'];
  const requests = ['{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n', '{"jsonrpc":"2.0","method":"notifications/initialized"}\n', '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n', '{"jsonrpc":"2.0","id":3,"method":"tools/list"}\n'];
  const bridgeOutput: string[] = [];
  await runStdioBridge(Readable.from(requests), { [MCP_URL_ENV]: 'http://127.0.0.1:1/mcp', GLIMMERVOID_PACK_HUB_TOKEN: 'hub-bearer' }, { write: (text: string) => bridgeOutput.push(text) }, packArgs);
  const resultsById = Object.fromEntries(bridgeOutput.map((line) => JSON.parse(line)).map((reply) => [reply.id, reply.result]));
  assert.deepEqual(resultsById, { 1: { echoed: 'initialize' }, 2: { echoed: 'tools/list' }, 3: { echoed: 'tools/list' } });
  assert.equal(initializeCount, 2);
  assert.deepEqual([...seenAuthorizations], ['Bearer hub-bearer']);
  const outsideOutput: string[] = [];
  await runStdioBridge(Readable.from(['{"jsonrpc":"2.0","id":4,"method":"tools/list"}\n']), { GLIMMERVOID_PACK_HUB_TOKEN: 'hub-bearer' }, { write: (text: string) => outsideOutput.push(text) }, packArgs);
  assert.deepEqual(outsideOutput.map((line) => JSON.parse(line).result), [{ tools: [] }]);
  assert.equal(initializeCount, 2);
});

test('a call missing a field or carrying another action\'s field is refused naming the action and the fields', async () => {
  const { credential } = bootedBackend();
  const cases: [Record<string, unknown>, string][] = [
    [{ action: 'send', child: 'helper' }, 'session send needs text'],
    [{ action: 'close' }, 'session close needs child'],
    [{ action: 'limits', text: 'hello' }, 'session limits takes no other fields, so drop text'],
  ];
  for (const [toolArguments, expectedError] of cases) {
    const called = await resultOf(await callMcp('tools/call', { name: 'session', arguments: toolArguments }, credential));
    assert.equal(called.isError, true);
    assert.deepEqual(called.content, [{ type: 'text', text: expectedError }]);
  }
  const putWithTitle = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'put', board: 'flow', title: 'Flow' } }, credential));
  assert.deepEqual(putWithTitle.content, [{ type: 'text', text: 'whiteboard put takes board, ops and shouldIncludePlan, so drop title' }]);
});

for (const agent of ['claude-code', 'codex']) {
  test(`a ${agent} session spawns with the MCP server url in argv and its credential only in the environment`, async () => {
    const hooksBaseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-mcp-spawn-'));
    const spawnCalls: { args: string[]; env: Record<string, string | undefined> }[] = [];
    const session = new Session({
      id: `mcp-spawn-${agent}`,
      name: `mcp spawn ${agent}`,
      path: process.cwd(),
      agent,
      spawnCommand: { path: process.execPath, kind: 'exe' },
      hookRouter: new HookRouter(),
      getHookPort: () => 41234,
      hooksBaseDir,
      ptySpawn: (_file, args, options) => { spawnCalls.push({ args, env: options.env ?? {} }); return fakePty(); },
    });
    try {
      await session.start();
      const [spawnCall] = spawnCalls;
      assert.ok(spawnCall, 'the session spawned its agent');
      assert.ok(session.agentToken);
      assert.equal(spawnCall.env[MCP_CREDENTIAL_ENV], mcpCredentialFor(`mcp-spawn-${agent}`, session.agentToken));
      assert.ok(spawnCall.args.some((argument) => argument.includes('http://127.0.0.1:41234/mcp')), spawnCall.args.join(' '));
      assert.ok(spawnCall.args.some((argument) => argument.includes(MCP_CREDENTIAL_ENV)), spawnCall.args.join(' '));
      assert.ok(!spawnCall.args.some((argument) => argument.includes(session.agentToken ?? 'unset')));
    } finally {
      session.destroy();
      await fsp.rm(hooksBaseDir, { recursive: true, force: true });
    }
  });
}

async function newBoardAfterLeavingOthers(credential: string, title: string): Promise<Record<string, unknown>> {
  const listed = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'list' } }, credential));
  const boards = (listed.structuredContent as { boards: { id: string; connectedSessionIds: string[] }[] }).boards;
  for (const board of boards) {
    if (board.connectedSessionIds.includes(SESSION_ID)) {
      await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'disconnect', board: board.id } }, credential));
    }
    await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'delete', board: board.id } }, credential));
  }
  return resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'new', title } }, credential));
}

const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('show puts a file named relative to the session on a board as a card, counts as running show, and refuses a path that is not a file', async () => {
  const { credential, projectDir } = bootedBackend();
  fs.writeFileSync(path.join(projectDir, 'pixel.png'), ONE_PIXEL_PNG);
  const shown = await resultOf(await callMcp('tools/call', { name: 'show', arguments: { path: 'pixel.png', caption: 'one pixel' } }, credential));
  assert.notEqual(shown.isError, true, JSON.stringify(shown));
  assert.match(JSON.stringify(shown.structuredContent), /showed pixel\.png as box shown-1 on board/);
  assert.equal(bootedBackend().backend.getSession(SESSION_ID)?._ranCommands.has('show'), true);
  const shownBoardId = (shown.structuredContent as { board: { id: string } }).board.id;
  const queried = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'query', board: shownBoardId, ids: ['shown-1'] } }, credential));
  const [shownBox] = (queried.structuredContent as { elements: { title: string; borderless: boolean; lines?: unknown[] }[] }).elements;
  assert.deepEqual([shownBox?.title, shownBox?.borderless, shownBox?.lines ?? []], ['one pixel', true, []]);

  for (const requestedPath of ['missing.png', '.']) {
    const refused = await resultOf(await callMcp('tools/call', { name: 'show', arguments: { path: requestedPath } }, credential));
    assert.equal(refused.isError, true, requestedPath);
  }
});

test('a whiteboard put and get omit plan steps by default while keeping layout warnings, include plan steps when shouldIncludePlan is true, view returns a PNG of the board, and each put counts the puts since the session last viewed it', async () => {
  const { credential } = bootedBackend();
  const created = await newBoardAfterLeavingOthers(credential, 'mcp plan');
  assert.notEqual(created.isError, true, JSON.stringify(created));
  assert.equal(JSON.stringify(created).includes('glimmervoid whiteboard put'), false);
  const ops = [
    { op: 'board', title: 'mcp plan renamed' },
    { op: 'add', element: { kind: 'box', id: 'schema', title: 'Add the schema', place: 'plan', step: {} } },
    { op: 'add', element: { kind: 'box', id: 'route', title: 'Serve the route', place: 'plan', step: {} } },
    { op: 'add', element: { kind: 'wire', id: 'schema-to-route', from: 'schema', to: 'route' } },
  ];
  const put = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'put', board: 'mcp plan', ops } }, credential));
  assert.notEqual(put.isError, true, JSON.stringify(put));
  const putBody = put.structuredContent as { plan?: unknown; layoutWarnings: string[]; warnings?: string[] };
  assert.equal('plan' in putBody, false);
  assert.ok(Array.isArray(putBody.layoutWarnings));
  assert.ok(Array.isArray(putBody.warnings));

  const putWithPlan = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'put', board: 'mcp plan renamed', ops: [{ op: 'set', id: 'route', fields: { title: 'Serve the route now' } }], shouldIncludePlan: true } }, credential));
  assert.notEqual(putWithPlan.isError, true, JSON.stringify(putWithPlan));
  const putWithPlanBody = putWithPlan.structuredContent as { plan: { boxId: string; label: string; afterLabels: string[] }[]; layoutWarnings: string[] };
  assert.deepEqual(putWithPlanBody.plan.map((step) => [step.boxId, step.label, step.afterLabels]), [['schema', '1', []], ['route', '2', ['1']]]);
  assert.ok(Array.isArray(putWithPlanBody.layoutWarnings));

  const read = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'get', board: 'mcp plan renamed' } }, credential));
  assert.equal('plan' in (read.structuredContent as Record<string, unknown>), false);
  assert.ok(Array.isArray((read.structuredContent as { layoutWarnings: string[] }).layoutWarnings));

  const readWithPlan = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'get', board: 'mcp plan renamed', shouldIncludePlan: true } }, credential));
  assert.equal((readWithPlan.structuredContent as { plan: unknown[] }).plan.length, 2);

  const viewed = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'view', board: 'mcp plan renamed' } }, credential));
  assert.notEqual(viewed.isError, true, JSON.stringify(viewed));
  const [picture, viewText] = viewed.content as [{ type: string; data: string; mimeType: string }, { type: string; text: string }];
  assert.equal(picture?.type, 'image');
  assert.equal(picture?.mimeType, 'image/png');
  assert.deepEqual([...Buffer.from(picture?.data ?? '', 'base64').subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  const viewMetadata = JSON.parse(viewText?.text ?? '{}') as Record<string, unknown>;
  assert.equal('plan' in viewMetadata, false);
  assert.equal(viewMetadata.title, 'mcp plan renamed');
  assert.equal(typeof viewMetadata.version, 'number');
  assert.ok(Array.isArray(viewMetadata.layoutWarnings));

  const viewedWithPlan = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'view', board: 'mcp plan renamed', shouldIncludePlan: true } }, credential));
  assert.notEqual(viewedWithPlan.isError, true, JSON.stringify(viewedWithPlan));
  const [, viewPlanText] = viewedWithPlan.content as [unknown, { type: string; text: string }];
  const viewPlanMetadata = JSON.parse(viewPlanText?.text ?? '{}') as { plan: unknown[]; title: string; version: number; layoutWarnings: string[] };
  assert.equal(viewPlanMetadata.plan.length, 2);
  assert.equal(viewPlanMetadata.title, 'mcp plan renamed');
  assert.ok(Array.isArray(viewPlanMetadata.layoutWarnings));

  const unviewedCountsAfterView: (string | undefined)[] = [];
  for (const id of ['cache', 'queue']) {
    const nextPut = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'put', board: 'mcp plan renamed', ops: [{ op: 'add', element: { kind: 'box', id, title: id, place: 'aside' } }] } }, credential));
    const { warnings = [] } = nextPut.structuredContent as { warnings?: string[] };
    unviewedCountsAfterView.push(warnings.find((warning) => warning.includes('since it last viewed this board'))?.split(' by ')[0]);
  }
  assert.deepEqual(unviewedCountsAfterView, ['1 put', '2 puts']);
});

test('a region built from a whiteboard get reply pictures that box even when a plan band shifts pinned boxes', async () => {
  const { credential } = bootedBackend();
  await newBoardAfterLeavingOthers(credential, 'shifted coords board');
  const ops = [
    { op: 'add', element: { kind: 'box', id: 'step-a', title: 'Step A', place: 'plan', step: {} } },
    { op: 'add', element: { kind: 'box', id: 'step-b', title: 'Step B', place: 'plan', step: {} } },
    { op: 'add', element: { kind: 'box', id: 'pinned-box', title: 'Pinned box', place: { at: { x: 10_760, y: -1820 } } } },
  ];
  const put = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'put', board: 'shifted coords board', ops } }, credential));
  assert.notEqual(put.isError, true, JSON.stringify(put));

  const read = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'get', board: 'shifted coords board' } }, credential));
  assert.notEqual(read.isError, true, JSON.stringify(read));
  const elements = (read.structuredContent as { board: { elements: Record<string, { drawn?: { x: number; y: number; width: number; height: number } }> } }).board.elements;
  const pinnedDrawn = elements['pinned-box']?.drawn;
  const planDrawn = elements['step-a']?.drawn;
  assert.ok(pinnedDrawn && pinnedDrawn.y > -1820 && pinnedDrawn.width > 0 && pinnedDrawn.height > 0, JSON.stringify(pinnedDrawn));
  assert.ok(planDrawn && planDrawn.width > 0 && planDrawn.height > 0, JSON.stringify(planDrawn));

  const pixelSizeOf = (png: Buffer) => [png.readUInt32BE(16), png.readUInt32BE(20)];
  for (const drawn of [pinnedDrawn, planDrawn]) {
    const viewed = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'view', board: 'shifted coords board', region: drawn } }, credential));
    assert.notEqual(viewed.isError, true, JSON.stringify(viewed));
    const [picture] = viewed.content as { data: string; mimeType: string }[];
    assert.equal(picture?.mimeType, 'image/png');
    assert.deepEqual(pixelSizeOf(Buffer.from(picture?.data ?? '', 'base64')), [Math.round(drawn.width * 2), Math.round(drawn.height * 2)]);
  }

  const regionRead = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'get', board: 'shifted coords board', region: pinnedDrawn } }, credential));
  assert.notEqual(regionRead.isError, true, JSON.stringify(regionRead));
  const regionBody = regionRead.structuredContent as { elements: { id: string; drawn?: { x: number; y: number; width: number; height: number } }[]; plan?: unknown };
  assert.equal('plan' in regionBody, false);
  assert.deepEqual(regionBody.elements.find((element) => element.id === 'pinned-box')?.drawn, pinnedDrawn);
});

test('whiteboard view pictures only a named region at twice its size, and render writes the whole board to a PNG or SVG file at the named path, drawing each box role', async () => {
  const { credential, projectDir } = bootedBackend();
  await newBoardAfterLeavingOthers(credential, 'sharp board');
  const ops = [
    { op: 'add', element: { kind: 'box', id: 'near', title: 'Near', role: 'failure', place: { at: { x: 0, y: 0 } } } },
    { op: 'add', element: { kind: 'box', id: 'far', title: 'Far', role: 'fix', icon: 'bot', place: { at: { x: 900, y: 600 } } } },
  ];
  assert.notEqual((await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'put', board: 'sharp board', ops } }, credential))).isError, true);
  const pixelSizeOf = (png: Buffer) => [png.readUInt32BE(16), png.readUInt32BE(20)];

  const viewed = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'view', board: 'sharp board', region: { x: 0, y: 0, width: 300, height: 100 } } }, credential));
  assert.notEqual(viewed.isError, true, JSON.stringify(viewed));
  const [regionPicture] = viewed.content as { data: string }[];
  assert.deepEqual(pixelSizeOf(Buffer.from(regionPicture?.data ?? '', 'base64')), [600, 200]);

  const outside = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'view', board: 'sharp board', region: { x: 50_000, y: 50_000, width: 10, height: 10 } } }, credential));
  assert.equal(outside.isError, true);
  assert.match(JSON.stringify(outside.content), /the region lies outside the board/);

  const sliver = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'view', board: 'sharp board', region: { x: 10, y: 10, width: 0.1, height: 0.1 } } }, credential));
  assert.equal(sliver.isError, true);
  assert.match(JSON.stringify(sliver.content), /under one pixel of picture/);

  const rendered = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'render', board: 'sharp board', scale: 3 } }, credential));
  assert.notEqual(rendered.isError, true, JSON.stringify(rendered));
  const renderedBody = rendered.structuredContent as { wrote: string; format: string; width: number; height: number };
  assert.equal(renderedBody.format, 'png');
  const whole = pixelSizeOf(fs.readFileSync(renderedBody.wrote));
  assert.deepEqual(whole, [renderedBody.width, renderedBody.height]);
  assert.ok((whole[0] ?? 0) >= 1120 * 3, `the whole board at 3 pixels a unit, got ${whole.join('x')}`);

  const drawn = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'render', board: 'sharp board', format: 'svg' } }, credential));
  assert.notEqual(drawn.isError, true, JSON.stringify(drawn));
  const svgPath = (drawn.structuredContent as { wrote: string }).wrote;
  assert.match(fs.readFileSync(svgPath, 'utf8'), /^<svg .*<\/svg>\n$/s);
  const svgText = fs.readFileSync(svgPath, 'utf8');
  const markupOfBox = (boxId: string) => {
    const boxStart = svgText.lastIndexOf('<g class="wb-element', svgText.indexOf(`data-element-id="${boxId}"`));
    return svgText.slice(boxStart, svgText.indexOf('<g class="wb-element', boxStart + 1));
  };
  assert.match(markupOfBox('near'), /wb-tone-pink[\s\S]*data-icon="error"/, 'a failure box draws the failure icon on a pink card');
  assert.match(markupOfBox('far'), /data-icon="bot"/, 'an icon set on the box draws in place of its role icon');
  assert.deepEqual(['failure', 'fix'].map((role) => svgText.includes(`>${role}</text>`)), [true, true], 'the legend lists each role in use');
  const roleOnlyBoxes = ['claim', 'proof', 'patch'].map((id, column) => ({ op: 'add', element: { kind: 'box', id, title: id, role: 'proof', place: { at: { x: column * 300, y: 300 } } } }));
  const roleOnlyPut = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'put', board: 'sharp board', ops: roleOnlyBoxes } }, credential));
  assert.doesNotMatch(JSON.stringify(roleOnlyPut), /with no icon/, 'a box with a role draws an icon, so a put of them earns no missing-icon warning');
  assert.equal(path.dirname(svgPath), path.dirname(renderedBody.wrote));
  assert.equal(fs.statSync(svgPath).mode & 0o077, 0, 'a render is readable by the server account only');

  const [small, large] = await Promise.all([1, 3].map(async (scale) => (await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'render', board: 'sharp board', scale } }, credential))).structuredContent as { wrote: string; width: number; height: number }));
  assert.notEqual(small?.wrote, large?.wrote);
  for (const reply of [small, large]) assert.deepEqual(pixelSizeOf(fs.readFileSync(reply?.wrote ?? '')), [reply?.width, reply?.height]);
  assert.equal(path.relative(projectDir, svgPath).startsWith('..'), true, 'a render lands in a folder Glimmervoid owns, never one the agent names');

  await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'delete', board: 'sharp board' } }, credential));
  await waitFor(() => fs.readdirSync(path.dirname(svgPath)).length === 0, 'deleting the board removes every render of it');
});

test('whiteboard view pictures a board with a far-off box at a capped size', async () => {
  const { credential } = bootedBackend();
  await newBoardAfterLeavingOthers(credential, 'far board');
  const farBox = { op: 'add', element: { kind: 'box', id: 'far', title: 'Far', place: { at: { x: 0, y: 100_000 } } } };
  const put = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'put', board: 'far board', ops: [farBox] } }, credential));
  assert.notEqual(put.isError, true, JSON.stringify(put));
  const viewed = await resultOf(await callMcp('tools/call', { name: 'whiteboard', arguments: { action: 'view', board: 'far board' } }, credential));
  assert.notEqual(viewed.isError, true, JSON.stringify(viewed));
  const [picture] = viewed.content as { data: string }[];
  const png = Buffer.from(picture?.data ?? '', 'base64');
  assert.ok(png.readUInt32BE(16) <= 1600 && png.readUInt32BE(20) <= 4800, `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`);
});

test('every board just past the picture width still pictures instead of being refused', () => {
  const refusedOffsets: number[] = [];
  for (let boxOffset = 1400; boxOffset <= 1800; boxOffset += 1) {
    const box = { kind: 'box', id: 'edge', title: 'Edge', place: { at: { x: boxOffset, y: 0 } } };
    const board = Board.parse({ id: 'edge-board', title: 'edge', version: 1, caption: null, elements: { edge: box }, createdAt: 0, updatedAt: 0 });
    if (!boardPicture(board, layoutBoard(board)).ok) refusedOffsets.push(boxOffset);
  }
  assert.deepEqual(refusedOffsets, []);
});

test('an MCP reply shows the in-turn notice of a waking message without quieting it, so the next reply shows it again until the recipient reads', async () => {
  const { backend, credential } = bootedBackend();
  const spawned = await resultOf(await callMcp('tools/call', { name: 'session', arguments: { action: 'spawn', agent: 'stub', prompt: 'stand by' } }, credential));
  assert.notEqual(spawned.isError, true, JSON.stringify(spawned));
  const childId = (spawned.structuredContent as { sessionId?: string } | undefined)?.sessionId;
  assert.ok(childId, JSON.stringify(spawned));
  const childSession = backend.getSession(childId);
  assert.ok(childSession, 'the spawned child session exists');
  childSession._hooks.inject();
  assert.ok(childSession.agentToken, 'the spawned child was minted an agent token');
  const childCredential = mcpCredentialFor(childId, childSession.agentToken);
  try {
    const sent = await resultOf(await callMcp('tools/call', { name: 'session', arguments: { action: 'send', child: childId, text: 'main changed the plan' } }, credential));
    assert.notEqual(sent.isError, true, JSON.stringify(sent));
    const noticesOf = (toolReply: Record<string, unknown>) => JSON.stringify(toolReply.content).match(/Run glimmervoid read/g) ?? [];

    const firstReply = await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'list' } }, childCredential));
    const secondReply = await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'list' } }, childCredential));
    assert.deepEqual([noticesOf(firstReply).length, noticesOf(secondReply).length], [1, 1]);
    assert.equal(JSON.stringify(secondReply.content).includes('main changed the plan'), false);

    const read = await resultOf(await callMcp('tools/call', { name: 'session', arguments: { action: 'read' } }, childCredential));
    assert.match(JSON.stringify(read.content), /main changed the plan/);
    const afterRead = await resultOf(await callMcp('tools/call', { name: 'memory', arguments: { action: 'list' } }, childCredential));
    assert.equal(noticesOf(afterRead).length, 0);
  } finally {
    await callMcp('tools/call', { name: 'session', arguments: { action: 'close', child: childId } }, credential);
  }
});

test('display accepts text, callout, and detail strings up to their raised limits and rejects longer ones', async () => {
  const { credential } = bootedBackend();
  const bodyAtLimit = 'x'.repeat(1200);
  const detailAtLimit = 'd'.repeat(1000);
  const shown = await resultOf(await callMcp('tools/call', {
    name: 'display',
    arguments: {
      action: 'show',
      title: 'Display limit check',
      root: 'box',
      elements: {
        box: { type: 'stack', children: ['note', 'caption', 'tbl'] },
        note: { type: 'callout', title: 'Summary', text: bodyAtLimit, tone: 'neutral' },
        caption: { type: 'text', text: bodyAtLimit },
        tbl: { type: 'table', columns: ['Item'], rows: [[{ value: 'ok', detail: detailAtLimit }]] },
      },
    },
  }, credential));
  assert.notEqual(shown.isError, true, JSON.stringify(shown));

  const rejected = await resultOf(await callMcp('tools/call', {
    name: 'display',
    arguments: {
      action: 'show',
      title: 'Callout limit check',
      root: 'note',
      elements: { note: { type: 'callout', title: 'Summary', text: `${bodyAtLimit}x`, tone: 'neutral' } },
    },
  }, credential));
  assert.equal(rejected.isError, true, JSON.stringify(rejected));
  assert.match(firstTextOf(rejected.content), /callout text is at most 1200 characters/);

  const rejectedDetail = await resultOf(await callMcp('tools/call', {
    name: 'display',
    arguments: {
      action: 'show',
      title: 'Detail limit check',
      root: 'tbl',
      elements: { tbl: { type: 'table', columns: ['Item'], rows: [[{ value: 'ok', detail: `${detailAtLimit}d` }]] } },
    },
  }, credential));
  assert.equal(rejectedDetail.isError, true, JSON.stringify(rejectedDetail));

  await resultOf(await callMcp('tools/call', { name: 'display', arguments: { action: 'clear' } }, credential));
});
