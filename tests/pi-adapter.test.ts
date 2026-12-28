import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

import pi, { tooOldReason } from '../session/adapters/pi.ts';
import { renderPiExtension } from '../session/core/pi-extension-core.ts';
import { createPackStore } from '../server/packs/pack-store.ts';
import { packsStatePath } from '../server/packs/pack-files.ts';
import { waitFor } from './helpers/wait-for.ts';
import { installApprovedAgentPack } from './helpers/approved-agent-pack.ts';
import { glimmervoidHomeDir } from '../server/config/config-file.ts';
import { CONVERSATION_PERMISSION_HOOK_EVENT } from '../shared/contracts/session.ts';
import { extractOscTaskTitle } from '../session/core/task-title-core.ts';
import { PACK_HOOK_FILES_ENV } from '../session/core/pack-hook-core.ts';
import type { GeneratedHomeInjection } from '../session/adapters/index.ts';

type PiHandler = (event: Record<string, unknown>, context: FakePiContext) => Promise<unknown>;

interface PiTool {
  name: string;
  execute(toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: undefined, context: FakePiContext): Promise<unknown>;
}

interface FakePiContext {
  hasUI: boolean;
  cwd: string;
  sessionManager: { getSessionId(): string };
  ui: {
    confirm(title: string, body: string): Promise<boolean>;
    select(title: string, choices: string[]): Promise<string | undefined>;
    input(title: string): Promise<string | undefined>;
  };
}

const REFUSED_UI: FakePiContext['ui'] = { confirm: async () => false, select: async () => undefined, input: async () => undefined };

function fakeContext(ui: Partial<FakePiContext['ui']> = {}, cwd = process.cwd()): FakePiContext {
  return { hasUI: true, cwd, sessionManager: { getSessionId: () => 'pi-session' }, ui: { ...REFUSED_UI, ...ui } };
}

const RelayedBody = z.looseObject({ hook_event_name: z.string().optional(), prompt: z.string().optional(), cwd: z.string().optional(), tool_input: z.unknown().optional() });
type RelayedBody = z.infer<typeof RelayedBody>;

const KNOWN_TOOLS = [
  { name: 'apply_patch' },
  { name: 'mcp__docs__search', annotations: { readOnlyHint: true } },
  { name: 'mcp__docs__delete', annotations: { destructiveHint: true } },
];

const RELAY_STUB_SOURCE = `import fs from "node:fs";
let body = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (body += chunk));
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.RELAY_LOG, process.argv[2] + "\\n");
  fs.appendFileSync(process.env.RELAY_LOG + ".bodies", body + "\\n");
  if (process.env.RELAY_HELD_REPLY && process.argv[2] === process.env.RELAY_HELD_EVENT) process.stdout.write(process.env.RELAY_HELD_REPLY);
});
`;

async function runExtension(extensionPath: string, piApi: Record<string, unknown>): Promise<void> {
  const extensionModule: unknown = await import(pathToFileURL(extensionPath).href);
  assert.ok(typeof extensionModule === 'object' && extensionModule !== null && 'default' in extensionModule && typeof extensionModule.default === 'function');
  Reflect.apply(extensionModule.default, undefined, [piApi]);
}

async function loadExtensionWithRelayLog(folder: string): Promise<{ handlers: Map<string, PiHandler>; toolsByName: Map<string, PiTool>; sentMessages: unknown[]; relayedEvents(): string[]; relayedBodies(): RelayedBody[] }> {
  const relayStubPath = path.join(folder, 'relay-stub.mjs');
  const relayLogPath = path.join(folder, 'relay.log');
  fs.writeFileSync(relayStubPath, RELAY_STUB_SOURCE);
  const extensionSource = renderPiExtension([process.execPath, relayStubPath], [process.execPath, relayStubPath]);
  assert.ok(extensionSource);
  const extensionPath = path.join(folder, 'glimmervoid.mjs');
  fs.writeFileSync(extensionPath, extensionSource);
  process.env.GLIMMERVOID_HOOK_URL = 'http://127.0.0.1:1/hook/test';
  process.env.RELAY_LOG = relayLogPath;
  const handlers = new Map<string, PiHandler>();
  const toolsByName = new Map<string, PiTool>();
  const sentMessages: unknown[] = [];
  await runExtension(extensionPath, {
    on: (eventName: string, handler: PiHandler) => handlers.set(eventName, handler),
    registerFlag: () => {},
    getFlag: () => false,
    getAllTools: () => KNOWN_TOOLS,
    registerMcpServer: () => {},
    sendMessage: (message: unknown, options: unknown) => sentMessages.push([message, options]),
    registerTool: (tool: PiTool) => toolsByName.set(tool.name, tool),
  });
  const relayedEvents = () => (fs.existsSync(relayLogPath) ? fs.readFileSync(relayLogPath, 'utf8').trim().split('\n') : []);
  const relayedBodies = () => (fs.existsSync(`${relayLogPath}.bodies`) ? fs.readFileSync(`${relayLogPath}.bodies`, 'utf8').trim().split('\n').map((line) => RelayedBody.parse(JSON.parse(line))) : []);
  return { handlers, toolsByName, sentMessages, relayedEvents, relayedBodies };
}

async function waitForRelayedCount(relayedEvents: () => string[], count: number): Promise<string[]> {
  await waitFor(() => relayedEvents().length >= count, `pi relayed ${count} events`, 5000);
  return relayedEvents();
}

test('a pi turn with a denied bash call relays events the pi adapter reads as Claude-like status, blocks the denied call, and runs a read-only command without asking', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-extension-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const { handlers, relayedEvents } = await loadExtensionWithRelayLog(folder);
  const context = fakeContext();
  const emit = (eventName: string, event: Record<string, unknown> = {}) => handlers.get(eventName)?.(event, context);

  await emit('session_start', { reason: 'startup' });
  await emit('input', { text: 'run ls', source: 'interactive' });
  await emit('before_agent_start', { messageType: 'user', prompt: 'run ls' });
  await emit('agent_start');
  const readOnlyDecision = await emit('tool_call', { toolName: 'bash', input: { command: 'git status' } });
  const toolDecision = await emit('tool_call', { toolName: 'bash', input: { command: 'ls; rm -rf build' } });
  const powershellDecision = await emit('tool_call', { toolName: 'powershell', input: { command: 'Remove-Item -Recurse build' } });
  await emit('agent_settled', { aborted: false });

  assert.equal(readOnlyDecision, undefined);
  assert.deepEqual(toolDecision, { block: true, reason: 'The operator denied this bash call.' });
  assert.deepEqual(powershellDecision, { block: true, reason: 'The operator denied this powershell call.' });
  const statuses = (await waitForRelayedCount(relayedEvents, 8)).map((event) => pi.mapHookToSignal(event));
  assert.deepEqual(statuses, ['session-start', 'resume', 'working', 'awaiting-input', 'working', 'awaiting-input', 'working', 'ready']);
});

test('a pi question held for the parent returns the parent answers as the tool result, without asking in the terminal', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-extension-'));
  t.after(() => {
    delete process.env.RELAY_HELD_EVENT;
    delete process.env.RELAY_HELD_REPLY;
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const answeredReason = 'Answered in Glimmervoid: Do you prefer red or blue? = Blue. Take these as the answers and continue without asking again.';
  process.env.RELAY_HELD_EVENT = CONVERSATION_PERMISSION_HOOK_EVENT;
  process.env.RELAY_HELD_REPLY = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: answeredReason } });
  const { toolsByName, relayedEvents } = await loadExtensionWithRelayLog(folder);
  const askedInTerminal: string[] = [];
  const context = fakeContext({ confirm: async (title) => { askedInTerminal.push(title); return false; } });
  const questionTool = toolsByName.get('ask_user_question');
  assert.ok(questionTool);
  const toolResult = await questionTool.execute('call-1', { questions: [{ question: 'Do you prefer red or blue?', options: [{ label: 'Red' }, { label: 'Blue' }] }] }, undefined, undefined, context);
  assert.deepEqual(toolResult, { content: [{ type: 'text', text: answeredReason }], details: {} }, 'the held question returns the parent answers as its result');
  assert.deepEqual(askedInTerminal, []);
  assert.deepEqual(await waitForRelayedCount(relayedEvents, 1), [CONVERSATION_PERMISSION_HOOK_EVENT]);
});

test('pi launches the extension file its generated home writes', (t) => {
  const injection = pi.hooks.injection as GeneratedHomeInjection;
  const prepared = injection.prepareHome(process.env, { listenerPort: 4321, folderTrustRoot: os.tmpdir(), sessionFolder: os.tmpdir(), isCleanHome: false, packSkillDirs: ['/skills/review'], packServers: [{ name: 'executor', url: 'https://executor.example/mcp', secret: 'EXECUTOR_TOKEN' }] });
  assert.ok(!('refusal' in prepared));
  t.after(() => fs.rmSync(prepared.home, { recursive: true, force: true }));
  const args = pi.buildArgs({ resumeSessionId: 'pi-session' });
  assert.equal(args[0], '-e');
  assert.ok(fs.readFileSync(args[1] ?? '', 'utf8').includes('agent_settled'));
  assert.deepEqual(JSON.parse(prepared.homeEnvValue ?? '{}'), {
    mcpUrl: 'http://127.0.0.1:4321/mcp',
    skillPaths: ['/skills/review'],
    packServers: [{ name: 'executor', url: 'https://executor.example/mcp', secretEnv: 'GLIMMERVOID_PACK_EXECUTOR_TOKEN' }],
  });
  assert.deepEqual(args.slice(2), ['--session-id', 'pi-session']);
});

test('a pack hook that denies a pi shell or edit call blocks it before pi asks, and no hook process starts for a tool no pack hook watches', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-extension-'));
  t.after(() => {
    delete process.env.RELAY_HELD_EVENT;
    delete process.env.RELAY_HELD_REPLY;
    delete process.env[PACK_HOOK_FILES_ENV];
    fs.rmSync(folder, { recursive: true, force: true });
  });
  process.env[PACK_HOOK_FILES_ENV] = path.join(folder, 'hooks.json');
  process.env.RELAY_HELD_EVENT = 'packHooks';
  process.env.RELAY_HELD_REPLY = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '[gates/spec-gate] no spec' } });
  const { handlers, relayedEvents } = await loadExtensionWithRelayLog(folder);
  const askedInTerminal: string[] = [];
  const context = fakeContext({ confirm: async (title) => { askedInTerminal.push(title); return true; } });
  const callTool = (toolName: string, input: Record<string, unknown>) => handlers.get('tool_call')?.({ toolName, input }, context);

  assert.equal(await callTool('read', { path: 'notes.md' }), undefined);
  assert.deepEqual(relayedEvents(), [], 'a read starts no hook process');
  assert.deepEqual(await callTool('bash', { command: 'git push' }), { block: true, reason: '[gates/spec-gate] no spec' });
  assert.deepEqual(await callTool('write', { path: 'blocked.txt' }), { block: true, reason: '[gates/spec-gate] no spec' });
  assert.deepEqual(askedInTerminal, []);
});

test('pi refuses to start in the session sandbox or a clean home, with the reason, and writes nothing', () => {
  const injection = pi.hooks.injection as GeneratedHomeInjection;
  const launch = { listenerPort: 4321, folderTrustRoot: os.tmpdir(), sessionFolder: os.tmpdir(), isCleanHome: false };
  const sandboxed = injection.prepareHome(process.env, { ...launch, isSandboxed: true });
  assert.ok('refusal' in sandboxed);
  assert.match(sandboxed.refusal, /session sandbox/);
  const cleanHome = injection.prepareHome(process.env, { ...launch, isCleanHome: true });
  assert.ok('refusal' in cleanHome);
  assert.equal(fs.existsSync(pi.buildArgs()[1] ?? ''), false);
});

test('a pi window title names a task only once the operator named the session', () => {
  const piLetter = String.fromCharCode(0x3c0);
  assert.equal(extractOscTaskTitle(`${piLetter} - work`, 'work', pi.titleProfile.taskTitle), null);
  assert.equal(extractOscTaskTitle(`${piLetter} - Fix auth - work`, 'work', pi.titleProfile.taskTitle), 'Fix auth');
});

test('a pi launch passes its flags before the prompt, so a prompt that starts with a dash is never read as one', () => {
  const args = pi.buildArgs({ dangerouslySkipPermissions: true, extraArgs: ['--model', 'openrouter/deepseek/deepseek-v4.1-flash-1017'], initialPrompt: '--version' });
  assert.deepEqual(args.slice(2), ['--glimmervoid-skip-permissions', '--model', 'openrouter/deepseek/deepseek-v4.1-flash-1017', '--', '--version']);
});

test('a pi launch keeps a prompt that starts with an at sign from being read as a file name', () => {
  assert.deepEqual(pi.buildArgs({ initialPrompt: '@README.md explain this' }).slice(2), ['--', ' @README.md explain this']);
});

test('a pi older than the extension needs is refused with the update command, and an unreadable version is not', () => {
  assert.match(tooOldReason('0.87.1') ?? '', /pi 0\.87\.1 is too old.*npm install -g @earendil-works\/pi-coding-agent@latest/);
  for (const version of ['1.2.0', '1.12.0', null]) assert.equal(tooOldReason(version), null);
});

async function loadInFolder(testContext: test.TestContext) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-extension-')));
  testContext.after(() => {
    delete process.env[PACK_HOOK_FILES_ENV];
    delete process.env.RELAY_HELD_EVENT;
    delete process.env.RELAY_HELD_REPLY;
    fs.rmSync(folder, { recursive: true, force: true });
  });
  return { folder, ...(await loadExtensionWithRelayLog(folder)) };
}

test('pi reports a prompt only once pi accepts it, and its context travels as a hidden message beside the typed text', async (t) => {
  process.env.RELAY_HELD_EVENT = 'UserPromptSubmit';
  process.env.RELAY_HELD_REPLY = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'board note' } });
  const { handlers, relayedEvents, relayedBodies, sentMessages } = await loadInFolder(t);
  const emit = (eventName: string, event: Record<string, unknown> = {}) => handlers.get(eventName)?.(event, fakeContext());
  const contextMessage = { customType: 'glimmervoid-context', content: 'board note', display: false };

  assert.deepEqual(await emit('input', { text: 'no login yet', source: 'interactive' }), { action: 'continue' });
  assert.deepEqual(relayedEvents(), [], 'a prompt pi may still refuse is not reported');
  await emit('input', { text: '/skill:review it', source: 'interactive' });
  assert.deepEqual(await emit('before_agent_start', { messageType: 'user', prompt: 'expanded skill text' }), { message: contextMessage });
  assert.deepEqual(relayedBodies().map(({ prompt }) => prompt), ['/skill:review it']);
  assert.equal(await emit('before_agent_start', { messageType: 'custom' }), undefined, 'a run an extension starts reports no prompt');

  await emit('input', { text: 'and this', source: 'interactive', streamingBehavior: 'steer' });
  assert.deepEqual(relayedBodies().map(({ prompt }) => prompt), ['/skill:review it', 'and this']);
  assert.deepEqual(sentMessages, [[contextMessage, { deliverAs: 'steer' }]]);
});

test('a pi dialog changes the status only while a turn runs', async (t) => {
  const { handlers, relayedEvents } = await loadInFolder(t);
  const emit = (eventName: string, event: Record<string, unknown> = {}) => handlers.get(eventName)?.(event, fakeContext());
  await emit('ui_prompt_start', { title: 'MCP servers' });
  await emit('ui_prompt_end');
  await emit('agent_start');
  await emit('ui_prompt_start', { title: 'Pick a branch' });
  await emit('ui_prompt_end');
  assert.deepEqual(await waitForRelayedCount(relayedEvents, 3), ['TurnStart', 'Elicitation', 'ElicitationResult']);
});

test('two pi questions asked at once open one after the other, so the last status relayed is never working while one is open', async (t) => {
  const { toolsByName, relayedEvents } = await loadInFolder(t);
  const openDialogs: ((choice: string) => void)[] = [];
  const context = fakeContext({ select: () => new Promise((resolve) => { openDialogs.push(resolve); }) });
  const ask = (question: string) => toolsByName.get('ask_user_question')?.execute('call', { questions: [{ question, options: [{ label: 'Yes' }] }] }, undefined, undefined, context);
  const answers = [ask('First?'), ask('Second?')];
  const heldThenAsked = [CONVERSATION_PERMISSION_HOOK_EVENT, 'Elicitation'];
  assert.deepEqual(await waitForRelayedCount(relayedEvents, 2), heldThenAsked);
  assert.equal(openDialogs.length, 1);
  openDialogs[0]?.('Yes');
  assert.deepEqual(await waitForRelayedCount(relayedEvents, 5), [...heldThenAsked, 'ElicitationResult', ...heldThenAsked]);
  openDialogs[1]?.('Yes');
  await Promise.all(answers);
  assert.equal((await waitForRelayedCount(relayedEvents, 6)).at(-1), 'ElicitationResult');
});

test('a pi question shows each option with its description and takes several picks when the agent allows them', async (t) => {
  const { toolsByName } = await loadInFolder(t);
  const shown: [string, string[]][] = [];
  const picks = ['Lint: biome, 5 s', 'Type my own answer', 'Done'];
  const context = fakeContext({ select: async (title, choices) => { shown.push([title, choices]); return picks.shift(); }, input: async () => 'docs' });
  const question = { question: 'Which checks?', multiSelect: true, options: [{ label: 'Lint', description: 'biome, 5 s' }, { label: 'Tests' }] };
  assert.deepEqual(await toolsByName.get('ask_user_question')?.execute('call', { questions: [question] }, undefined, undefined, context), { content: [{ type: 'text', text: 'The operator answered: "Which checks?"="Lint, docs"' }], details: {} });
  assert.deepEqual(shown, [
    ['Which checks? (pick one or more)', ['Lint: biome, 5 s', 'Tests', 'Type my own answer']],
    ['Which checks? (picked: Lint)', ['Done', 'Tests', 'Type my own answer']],
    ['Which checks? (picked: Lint, docs)', ['Done', 'Tests', 'Type my own answer']],
  ]);
});

test('pi asks before every tool that does not say it only reads, except Glimmervoid tools', async (t) => {
  const { handlers, toolsByName } = await loadInFolder(t);
  const asked: string[] = [];
  const context = fakeContext({ confirm: async (title) => { asked.push(title); return true; } });
  for (const toolName of [...toolsByName.keys(), 'read', 'codemode', 'mcp__docs__search', 'mcp__glimmervoid__session', 'apply_patch', 'mcp__docs__delete', 'tool_nobody_registered']) await handlers.get('tool_call')?.({ toolName, input: {} }, context);
  assert.deepEqual(asked, ['Allow apply_patch?', 'Allow mcp__docs__delete?', 'Allow tool_nobody_registered?']);
});

test('a pack hook sees the file pi will change, in the folder pi changes it in', async (t) => {
  process.env[PACK_HOOK_FILES_ENV] = 'hooks.json';
  const { folder, handlers, relayedBodies } = await loadInFolder(t);
  const blockedPath = path.join(folder, 'blocked file.txt');
  fs.writeFileSync(blockedPath, 'x');
  const context = fakeContext({ confirm: async () => true }, folder);
  const callTool = async (toolName: string, filePath: string) => {
    const event = { toolName, input: { path: filePath } };
    return { decision: await handlers.get('tool_call')?.(event, context), path: event.input.path };
  };
  const pathFromHome = `~/${path.relative(os.homedir(), blockedPath)}`;
  for (const spelling of [pathToFileURL(blockedPath).href, pathFromHome, blockedPath]) assert.equal((await callTool('write', spelling)).path, blockedPath);
  const watchedCalls = relayedBodies().filter(({ hook_event_name }) => hook_event_name === undefined);
  assert.deepEqual(watchedCalls.map(({ cwd, tool_input }) => [cwd, tool_input]), Array.from({ length: 3 }, () => [folder, { path: blockedPath }]));
  const nearSpelling = blockedPath.replace('blocked file', `blocked${String.fromCharCode(0xa0)}file`);
  assert.deepEqual((await callTool('edit', nearSpelling)).decision, { block: true, reason: `No file is at ${nearSpelling}. Spell the path as it is on disk.` });
});

test('a relay that cannot start loses its own event only', async (t) => {
  const { folder } = await loadInFolder(t);
  const brokenRelay = path.join(folder, 'broken-relay');
  fs.writeFileSync(brokenRelay, Buffer.from([0x7f, 0x45, 0x4c, 0x46]), { mode: 0o755 });
  const extensionPath = path.join(folder, 'broken.mjs');
  fs.writeFileSync(extensionPath, renderPiExtension([brokenRelay], [brokenRelay]) ?? '');
  const handlers = new Map<string, PiHandler>();
  await runExtension(extensionPath, { on: (eventName: string, handler: PiHandler) => handlers.set(eventName, handler), registerFlag: () => {}, registerMcpServer: () => {}, registerTool: () => {} });
  for (const attempt of [1, 2]) assert.equal(await handlers.get('session_start')?.({ reason: 'startup' }, fakeContext()), undefined, `start ${attempt} settles`);
});

test('pi trusts the session folder unless the operator already chose in pi, and leaves any other folder to pi', async (t) => {
  const { folder, handlers } = await loadInFolder(t);
  const packageFolder = path.join(folder, 'node_modules', '@earendil-works', 'pi-coding-agent');
  fs.mkdirSync(packageFolder, { recursive: true });
  fs.writeFileSync(path.join(packageFolder, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', type: 'module', exports: './index.js' }));
  fs.writeFileSync(path.join(packageFolder, 'index.js'), `export const getAgentDir = () => 'agent';
export class ProjectTrustStore { get() { return globalThis.piTrustChoice; } }
export const SettingsManager = { create: () => ({ getDefaultProjectTrust: () => globalThis.piTrustDefault }) };
`);
  t.after(() => { Reflect.deleteProperty(globalThis, 'piTrustChoice'); Reflect.deleteProperty(globalThis, 'piTrustDefault'); });
  const trustOf = (choice: boolean | null, fallback: string, cwd = process.cwd()) => {
    Object.assign(globalThis, { piTrustChoice: choice, piTrustDefault: fallback });
    return handlers.get('project_trust')?.({ cwd }, fakeContext());
  };
  assert.deepEqual(await trustOf(null, 'ask'), { trusted: 'yes' });
  assert.deepEqual(await trustOf(false, 'ask'), { trusted: 'undecided' });
  assert.deepEqual(await trustOf(null, 'never'), { trusted: 'undecided' });
  assert.deepEqual(await trustOf(null, 'ask', folder), { trusted: 'undecided' });
});

test('a pack that adds its own pi says in Packs that the built-in one is used', async (t) => {
  t.after(await installApprovedAgentPack('router', { id: 'pi', label: 'Router', command: 'pi', args: ['--provider', 'openrouter'] }));
  const homeDir = glimmervoidHomeDir();
  const packStore = createPackStore({ homeDir, statePath: packsStatePath(homeDir), env: process.env, log: { warn: () => {} } });
  t.after(() => packStore.stop());
  await packStore.start();
  assert.deepEqual(packStore.statusFrame().warnings, ['Glimmervoid has its own agent pi, so the one from router is not used; remove it from the pack, or give it another id to keep its command and arguments']);
});
