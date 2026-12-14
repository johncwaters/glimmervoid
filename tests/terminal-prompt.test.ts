import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate as settled } from 'node:timers/promises';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HookRouter } from '../detection/hook-source.ts';
import { Session } from '../session/sessions.ts';
import { ANTIGRAVITY_QUESTION_TOOL_NAME } from '../session/core/antigravity-plugin-core.ts';
import { ASK_USER_QUESTION_TOOL_NAME, REQUEST_USER_INPUT_ASYNC_TOOL_NAME } from '../shared/contracts/session.ts';
import { STATES } from '../shared/states.ts';
import { capturingPty } from './helpers/fake-pty.ts';
import { waitFor } from './helpers/wait-for.ts';

type HookPost = [event: string, payload: Record<string, unknown>];

interface PromptedAgent {
  agent: string;
  askToRun(command: string): HookPost[];
  askQuestion(question: string, labels: string[]): HookPost[];
  askQuestions(count: number): HookPost[];
  runNextTool: HookPost[];
  approveKeys: string[];
  secondOptionKeys: string[];
  closeKeys: string[];
}

const ESCAPE = '\x1b';
const FOCUS_CODEX_QUESTION = '\x1b[1;2D';
const CONVERSATION_ID = 'ddd34a0d-69d9-4548-8200-a1c7dbafc56c';
let antigravityCallCount = 0;

function antigravityAsks(name: string, args: Record<string, unknown>): HookPost[] {
  antigravityCallCount += 1;
  return [
    ['preinvocation', { conversationId: CONVERSATION_ID, invocationNum: 1 }],
    ['pretooluse', { conversationId: CONVERSATION_ID, toolCall: { id: `call_${antigravityCallCount}`, name, args } }],
    ['agentstate', { conversation_id: CONVERSATION_ID, agent_state: 'tool_use' }],
  ];
}

function claudeQuestion(question: string, labels: string[]) {
  return { question, header: 'Choice', options: labels.map((label) => ({ label, description: '' })), multiSelect: false };
}

function claudeAsks(toolName: string, toolInput: Record<string, unknown>): HookPost[] {
  return [['permissionrequest', { tool_name: toolName, tool_input: toolInput }]];
}

function codexAsks(questions: { title: string; options: string[] }[]): HookPost[] {
  const call = { tool_name: REQUEST_USER_INPUT_ASYNC_TOOL_NAME, tool_input: { questions } };
  return [['pretooluse', call], ['posttooluse', { ...call, tool_response: { accepted: true } }]];
}

const numberedTitles = (count: number) => Array.from({ length: count }, (_, index) => `Question ${index + 1}?`);

const PROMPTED_AGENTS: readonly PromptedAgent[] = [
  {
    agent: 'claude-code',
    askToRun: (command) => claudeAsks('Bash', { command }),
    askQuestion: (question, labels) => claudeAsks(ASK_USER_QUESTION_TOOL_NAME, { questions: [claudeQuestion(question, labels)] }),
    askQuestions: (count) => claudeAsks(ASK_USER_QUESTION_TOOL_NAME, { questions: numberedTitles(count).map((title) => claudeQuestion(title, ['Yes', 'No'])) }),
    runNextTool: [['pretooluse', { tool_name: 'Read', tool_input: { file_path: 'notes.md' } }]],
    approveKeys: ['1'], secondOptionKeys: ['2'], closeKeys: [ESCAPE],
  },
  {
    agent: 'codex',
    askToRun: (command) => [['permissionrequest', { tool_name: 'Bash', tool_input: { command } }]],
    askQuestion: (title, options) => codexAsks([{ title, options }]),
    askQuestions: (count) => codexAsks(numberedTitles(count).map((title) => ({ title, options: ['Yes', 'No'] }))),
    runNextTool: [['pretooluse', { tool_name: 'Bash', tool_input: { command: 'ls' } }]],
    approveKeys: ['y'], secondOptionKeys: [FOCUS_CODEX_QUESTION, '2'], closeKeys: [FOCUS_CODEX_QUESTION, '\x1d'],
  },
  {
    agent: 'antigravity',
    askToRun: (command) => antigravityAsks('run_command', { CommandLine: command, WaitMsBeforeAsync: 5000 }),
    askQuestion: (question, options) => antigravityAsks(ANTIGRAVITY_QUESTION_TOOL_NAME, { questions: [{ question, options, is_multi_select: false }] }),
    askQuestions: (count) => antigravityAsks(ANTIGRAVITY_QUESTION_TOOL_NAME, { questions: numberedTitles(count).map((question) => ({ question, options: ['Yes', 'No'], is_multi_select: false })) }),
    runNextTool: [['preinvocation', { conversationId: CONVERSATION_ID, invocationNum: 2 }], ['agentstate', { conversation_id: CONVERSATION_ID, agent_state: 'working' }]],
    approveKeys: ['1'], secondOptionKeys: ['2'], closeKeys: [ESCAPE],
  },
];

for (const { agent, askToRun, askQuestion, askQuestions, runNextTool, approveKeys, secondOptionKeys, closeKeys } of PROMPTED_AGENTS) {
  test(`${agent}: an answer is typed once, and only into the prompt it was given for`, async (context) => {
    const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-terminal-prompt-'));
    const router = new HookRouter();
    const typedKeys: string[] = [];
    const session = new Session({ id: agent, name: agent, path: projectPath, agent, hookRouter: router, getHookPort: () => 1, hooksBaseDir: path.join(projectPath, 'hooks'), observeToolCalls: true, statusDedupMs: 0 });
    context.after(() => {
      session.destroy();
      fs.rmSync(projectPath, { recursive: true, force: true });
    });
    session._hooks.inject();
    session.transition('user_start');
    session.transition('spawn_success', { spawnCwdExists: true });
    session.transition('first_output');
    session.ptyProcess = capturingPty(typedKeys);
    session._ptyAlive = true;
    const post = async (hooks: HookPost[]) => {
      for (const [event, hookPayload] of hooks) {
        const request = { glimmervoidId: session.id, event, token: session._hooks.token() ?? '', payload: hookPayload };
        assert.equal(router.handle({ ...request, payload: await router.enrich(request) }).status, 200);
      }
    };
    const askedPrompt = async (hooks: HookPost[]) => {
      await post(hooks);
      assert.equal(session.state, STATES.WAITING);
      return session.terminalPrompt.current();
    };
    const keysTyped = async (expectedKeys: string[], message: string) => {
      await waitFor(() => session.state !== STATES.WAITING, `${message}: the wait ends`, 5000);
      assert.deepEqual(typedKeys.splice(0), expectedKeys, message);
    };

    await post(runNextTool);
    const permission = await askedPrompt(askToRun('npm test'));
    assert.ok(permission?.kind === 'permission');
    assert.match(permission.summary, /npm test/);
    assert.equal(session.terminalPrompt.answer(permission.promptId, { kind: 'option', optionIndex: 0, label: 'Yes' }), false, 'a permission has no options');
    assert.equal(session.terminalPrompt.answer(permission.promptId, { kind: 'approve' }), true);
    assert.equal(session.terminalPrompt.answer(permission.promptId, { kind: 'approve' }), false, 'an answered prompt takes no second answer');
    await keysTyped(approveKeys, 'approve');

    await post(runNextTool);
    const denied = await askedPrompt(askToRun('npm run deploy'));
    assert.ok(denied);
    assert.equal(session.terminalPrompt.answer(permission.promptId, { kind: 'approve' }), false, 'an earlier approval never reaches the next command');
    assert.equal(session.terminalPrompt.answer(denied.promptId, { kind: 'deny' }), true);
    await keysTyped([ESCAPE], 'deny');

    await post(runNextTool);
    const question = await askedPrompt(askQuestion('Which way?', ['North', 'South']));
    assert.deepEqual(question?.kind === 'question' && [question.question, question.options], ['Which way?', ['North', 'South']]);
    assert.ok(question);
    assert.equal(session.terminalPrompt.answer(question.promptId, { kind: 'option', optionIndex: 1, label: 'North' }), false, 'the label must match the option');
    assert.equal(session.terminalPrompt.answer(question.promptId, { kind: 'option', optionIndex: 1, label: 'South' }), true);
    await keysTyped(secondOptionKeys, 'the second option');

    await post(runNextTool);
    const closed = await askedPrompt(askQuestion('Which way now?', ['North', 'South']));
    assert.ok(closed && session.terminalPrompt.answer(closed.promptId, { kind: 'close' }));
    await keysTyped(closeKeys, 'close');

    await post(runNextTool);
    assert.equal(await askedPrompt(askQuestions(2)), null, 'a question with two parts is answered by hand');

    session.transition('user_input');
    await post(runNextTool);
    const typedOver = await askedPrompt(askToRun('npm run lint'));
    assert.ok(typedOver);
    session.noteOperatorInput('x');
    assert.equal(session.terminalPrompt.current(), null);
    assert.equal(session.terminalPrompt.answer(typedOver.promptId, { kind: 'approve' }), false, 'a dialog the operator typed in takes no answer');
    assert.deepEqual(typedKeys, []);
  });
}

function waitingSession(context: TestContext, agent: string) {
  const router = new HookRouter();
  const typedKeys: string[] = [];
  const session = new Session({ id: 'two', name: 'two', path: os.tmpdir(), agent, hookRouter: router, getHookPort: () => 1, statusDedupMs: 0 });
  context.after(() => session.destroy());
  session._hooks.inject();
  session.state = STATES.RUNNING;
  session.ptyProcess = capturingPty(typedKeys);
  session._ptyAlive = true;
  const post = (event: string, payload: Record<string, unknown>) => router.handle({ glimmervoidId: 'two', event, token: session._hooks.token(), payload });
  const askToRun = (command: string, agentId?: string) => post('permissionrequest', { tool_name: 'Bash', tool_input: { command }, agent_id: agentId });
  return { session, typedKeys, post, askToRun };
}

test('a prompt is answered by hand until every other open prompt is settled', (context) => {
  const { session, post, askToRun } = waitingSession(context, 'claude-code');
  askToRun('npm test', 'first');
  assert.notEqual(session.terminalPrompt.current(), null);
  askToRun('npm run deploy', 'second');
  assert.equal(session.state, STATES.WAITING);
  assert.equal(session.terminalPrompt.current(), null);

  session.noteOperatorInput('1');
  post('posttooluse', { tool_name: 'Bash', tool_input: { command: 'npm test' }, agent_id: 'first' });
  askToRun('git status', 'first');
  assert.equal(session.terminalPrompt.current(), null, 'the second agent still shows its own prompt');

  session.noteOperatorInput('1');
  post('posttooluse', { tool_name: 'Bash', tool_input: { command: 'npm run deploy' }, agent_id: 'second' });
  post('posttooluse', { tool_name: 'Bash', tool_input: { command: 'git status' }, agent_id: 'first' });
  askToRun('git log', 'first');
  assert.notEqual(session.terminalPrompt.current(), null);

  session.noteOperatorInput('1');
  post('notification', { notification_type: 'elicitation_dialog' });
  askToRun('git diff');
  assert.equal(session.terminalPrompt.current(), null, 'a prompt no hook describes counts as open');
});

test('a command too long to show whole is answered by hand', (context) => {
  const { session, askToRun } = waitingSession(context, 'claude-code');
  askToRun(`echo ${'x'.repeat(500)}; npm run deploy`);
  assert.equal(session.state, STATES.WAITING);
  assert.equal(session.terminalPrompt.current(), null);
});

test('a command asked while an answer is being typed gets none of its keys', async (context) => {
  const { session, typedKeys, post, askToRun } = waitingSession(context, 'codex');
  post('pretooluse', { tool_name: REQUEST_USER_INPUT_ASYNC_TOOL_NAME, tool_input: { questions: [{ title: 'Which way?', options: ['North', 'South'] }] } });
  const question = session.terminalPrompt.current();
  context.mock.timers.enable({ apis: ['setTimeout'] });
  assert.ok(question && session.terminalPrompt.answer(question.promptId, { kind: 'option', optionIndex: 1, label: 'South' }));
  askToRun('npm run deploy');
  context.mock.timers.tick(1000);
  await settled();
  assert.deepEqual(typedKeys, [FOCUS_CODEX_QUESTION]);
  assert.equal(session.state, STATES.WAITING);
  assert.equal(session.terminalPrompt.current(), null);
});
