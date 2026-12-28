import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { glimmervoidHomeDir } from '../server/config/config-file.ts';
import { AgentModelCatalog } from '../shared/contracts/agent-models.ts';
import type { ClientMessage, ServerMessage } from '../shared/contracts/index.ts';
import { recentModelsFor } from '../shared/start-picks-core.ts';
import { dashboardClient, openRecordingSocket, waitForMessage } from './helpers/dashboard-ws.ts';
import { AGENT_DEADLINE_MS, restartableServer } from './helpers/restartable-server.ts';
import { waitFor } from './helpers/wait-for.ts';

const FLASH = 'deepseek/deepseek-v4.1-flash-1017';
const MODEL_LIST_PATH = path.join(import.meta.dirname, 'fixtures', 'agent-models', 'pi-available-models.jsonl');
const CAPTURED_SESSION_PATH = path.join(import.meta.dirname, 'fixtures', 'conversation', 'pi-session.jsonl');

const PI_PROGRAM = `
const fs = require('node:fs');
const path = require('node:path');
const words = process.argv.slice(2);
const valueOf = (flag) => (words.includes(flag) ? words[words.indexOf(flag) + 1] : null);
if (words.includes('--version')) { console.log('1.12.0'); process.exit(0); }
if (valueOf('--mode') === 'rpc') process.stdout.write(fs.readFileSync(${JSON.stringify(MODEL_LIST_PATH)}), () => process.exit(0));
if (valueOf('--mode') !== 'rpc') run();

async function run() {
  const conversationId = valueOf('--session-id') ?? require('node:crypto').randomUUID();
  const sessionFile = path.join(valueOf('--session-dir'), '2026-12-28T10-00-00-000Z_' + conversationId + '.jsonl');
  const row = (fields) => JSON.stringify({ timestamp: new Date().toISOString(), ...fields }) + '\\n';
  const usage = (cost) => ({ input: 100, output: 10, cacheRead: 40, cacheWrite: 0, totalTokens: 150, cost });
  const reply = (id, model, content, cost) => row({ type: 'message', id, message: { role: 'assistant', provider: 'openrouter', model, content, usage: usage(cost) } });
  const answer = (prompt) => {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, [
      row({ type: 'session', version: 3, id: conversationId, cwd: process.cwd() }),
      row({ type: 'message', id: 'asked', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }),
      ...fs.readFileSync(${JSON.stringify(CAPTURED_SESSION_PATH)}, 'utf8').split(/(?<=\\n)/).slice(1),
      row({ type: 'message', id: 'listed', message: { role: 'bashExecution', command: 'seq 99999', output: '99999', exitCode: 0, cancelled: false, truncated: true } }),
      reply('billed', '${FLASH}', [{ type: 'text', text: 'built' }], { total: 0.25, totalFromProvider: true }),
      reply('estimated', 'maker/no-list-price', [{ type: 'text', text: 'done' }], { total: 0.5 }),
    ].join(''));
  };
  fs.appendFileSync(path.join(__dirname, 'launches.log'), JSON.stringify({ cwd: process.cwd(), words, sessionFile }) + '\\n');
  const hook = async (event, fields = {}) => {
    const url = new URL(process.env.GLIMMERVOID_HOOK_URL);
    url.pathname += '/' + event.toLowerCase();
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + url.searchParams.get('t') }, body: JSON.stringify({ session_id: conversationId, transcript_path: sessionFile, hook_event_name: event, ...fields }) });
  };
  process.stdin.setRawMode?.(true);
  let typed = '';
  process.stdin.on('data', async (keys) => {
    typed += keys;
    if (!typed.endsWith('\\r')) return;
    const prompt = typed.replace(/\\x1b\\[[0-9]*~|\\r/g, '');
    typed = '';
    await hook('UserPromptSubmit', { prompt });
    answer(prompt);
    await hook('Stop');
  });
  await hook('SessionStart', { source: 'startup' });
}
`;

const PiCatalog = z.object({ agentModels: AgentModelCatalog });
const PiLaunch = z.object({ cwd: z.string(), words: z.array(z.string()), sessionFile: z.string() });
type PiLaunch = z.infer<typeof PiLaunch>;

function installPi(binFolder: string): { launches: () => PiLaunch[] } {
  fs.mkdirSync(binFolder, { recursive: true });
  const programPath = path.join(binFolder, 'pi-program.cjs');
  fs.writeFileSync(programPath, PI_PROGRAM);
  fs.writeFileSync(path.join(binFolder, 'pi'), `#!/bin/sh\nexec '${process.execPath}' '${programPath}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(binFolder, 'pi.cmd'), '@node "%~dp0pi-program.cjs" %*\r\n');
  const launchLog = path.join(binFolder, 'launches.log');
  return { launches: () => (fs.existsSync(launchLog) ? fs.readFileSync(launchLog, 'utf8').split('\n').slice(0, -1).map((line) => PiLaunch.parse(JSON.parse(line))) : []) };
}

async function dashboardOnPi(testContext: TestContext) {
  const { boot, port, folder, launches } = await restartableServer(testContext, installPi, 'pi');
  fs.mkdirSync(glimmervoidHomeDir(), { recursive: true });
  fs.writeFileSync(path.join(glimmervoidHomeDir(), 'litellm-pricing.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), models: {} }));
  await boot();
  const dashboard = await openRecordingSocket<ServerMessage>(await dashboardClient(port()));
  const ask = async <Type extends ServerMessage['type']>(request: ClientMessage, replyType: Type) => {
    const requestId = randomUUID();
    dashboard.ws.send(JSON.stringify({ ...request, requestId }));
    return waitForMessage(dashboard, (frame): frame is Extract<ServerMessage, { type: Type }> => frame.type === replyType && 'requestId' in frame && frame.requestId === requestId, replyType);
  };
  const nextLaunch = async (start: ClientMessage): Promise<PiLaunch & { sessionId: string }> => {
    const launchCount = launches().length;
    const added = await ask(start, 'add-session-result');
    assert.ok(added.ok && added.sessionId, added.error ?? 'the session was not added');
    await waitFor(() => launches().length > launchCount, 'pi starts', AGENT_DEADLINE_MS);
    return { ...launches()[launchCount], sessionId: added.sessionId };
  };
  const newProject = (name: string): string => {
    const projectPath = path.join(folder, name);
    fs.mkdirSync(projectPath);
    return projectPath;
  };
  return { ask, nextLaunch, newProject, folder };
}

const wordAfter = (words: readonly string[], flag: string): string | undefined => (words.includes(flag) ? words[words.indexOf(flag) + 1] : undefined);

test('an OpenRouter model picked for a new session runs in pi, and its chat, its billed cost and the recent models reach the dashboard', async (testContext) => {
  const { ask, nextLaunch, newProject } = await dashboardOnPi(testContext);
  const piModels = async () => PiCatalog.parse((await ask({ type: 'get-settings' }, 'settings')).settings).agentModels.agents.find(({ agent }) => agent === 'pi')?.models ?? [];
  await waitFor(async () => (await piModels()).length > 0, 'the pi models are listed', AGENT_DEADLINE_MS);
  const listed = await piModels();
  assert.deepEqual(listed.find(({ id }) => id === FLASH)?.options.flatMap(({ choices }) => choices), ['off', 'low', 'high', 'max']);
  assert.deepEqual(listed.map(({ id }) => id).filter((id) => /^~|^openrouter\/|:/.test(id)), []);

  const projectPath = newProject('picked');
  const { words, sessionId } = await nextLaunch({ type: 'add-session', name: 'picked', path: projectPath, agent: 'pi', prompt: 'build it', setup: { agent: 'pi', model: FLASH, options: [{ id: 'effort', value: 'high' }] } });
  assert.deepEqual([wordAfter(words, '--model'), wordAfter(words, '--thinking')], [`openrouter/${FLASH}`, 'high']);
  const { picks } = await ask({ type: 'list-start-picks' }, 'start-picks');
  assert.deepEqual(recentModelsFor(picks, 'pi'), [FLASH]);

  const chat = async () => (await ask({ type: 'session-trace', id: sessionId, after: 0 }, 'session-trace-response')).records;
  await waitFor(async () => (await chat()).some((record) => record.kind === 'assistant' && record.text === 'done'), 'the pi chat is traced', AGENT_DEADLINE_MS);
  const records = await chat();
  const firstPrompt = records.findIndex((record) => record.kind === 'prompt' && record.text === 'build it');
  const capturedKinds = ['prompt', 'thinking', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'assistant'];
  const cutCommandKinds = ['tool_call', 'tool_result'];
  assert.deepEqual(records.slice(firstPrompt).map(({ kind }) => kind), ['prompt', ...capturedKinds, ...cutCommandKinds, 'assistant', 'assistant']);
  assert.deepEqual(records.flatMap((record) => (record.kind === 'tool_result' ? [record.truncated] : [])), [false, false, true]);

  const report = await ask({ type: 'request-usage-report', force: true }, 'usage-report');
  assert.partialDeepStrictEqual(report, { ranges: { month: { byAgent: [{ key: 'pi', costUSD: 0.25 }] } }, pricing: { missing: ['openrouter/maker/no-list-price'] } });
});

test('a pi chat from another folder resumes as a copy in the session folder the operator set in pi', async (testContext) => {
  const { ask, nextLaunch, newProject, folder } = await dashboardOnPi(testContext);
  const operatorFolder = path.join(folder, 'operator-sessions');
  const agentFolder = process.env.PI_CODING_AGENT_DIR ?? assert.fail('the pi folder is isolated');
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  fs.mkdirSync(agentFolder, { recursive: true });
  fs.mkdirSync(operatorFolder);
  fs.writeFileSync(path.join(agentFolder, 'settings.json'), JSON.stringify({ sessionDir: operatorFolder }));
  const conversationId = randomUUID();
  const original = path.join(operatorFolder, `2026-12-28T09-00-00-000Z_${conversationId}.jsonl`);
  const resume = (name: string): ClientMessage => ({ type: 'add-session', name, path: path.join(folder, name), agent: 'pi', resumeSessionId: conversationId });
  const writeOriginal = (cwd: string) => fs.writeFileSync(original, `${JSON.stringify({ type: 'session', version: 3, id: conversationId, cwd })}\n`);

  newProject('elsewhere');
  writeOriginal(path.join(folder, 'first'));
  const copied = await nextLaunch(resume('elsewhere'));
  assert.deepEqual(['--session-dir', '--fork', '--session-id'].map((flag) => wordAfter(copied.words, flag)), [operatorFolder, original, conversationId]);

  await ask({ type: 'remove-session', id: copied.sessionId, force: true, discardWork: true }, 'remove-session-result');
  const owned = newProject('owned');
  writeOriginal(fs.realpathSync(owned));
  const opened = await nextLaunch(resume('owned'));
  assert.deepEqual(['--session-dir', '--fork', '--session-id'].map((flag) => wordAfter(opened.words, flag)), [operatorFolder, undefined, conversationId]);
});
