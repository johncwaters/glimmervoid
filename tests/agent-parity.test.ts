import './helpers/isolate-home.ts';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { STATES } from '../shared/states.ts';
import { TraceRecord } from '../shared/contracts/trace.ts';
import { PackWorkers } from '../shared/contracts/pack.ts';
import { parseAntigravityUsageLine } from '../server/usage/core/usage-antigravity-core.ts';
import { createCodexUsageState, parseCodexUsageLine } from '../server/usage/core/usage-codex-core.ts';
import { parseUsageLine } from '../server/usage/core/usage-entry-core.ts';
import type { UsageEntry } from '../server/usage/core/usage-entry-core.ts';
import { transcriptSourceOf } from '../server/trace/conversation-sources.ts';
import type { SessionState } from '../shared/states.ts';
import { replayThroughSession } from './helpers/session-replay.ts';
import { BUILT_IN_AGENTS } from '../session/adapters/index.ts';
import { Session } from '../session/sessions.ts';
import { installCapturedAgents } from './helpers/captured-agents.ts';
import { capturingPty } from './helpers/fake-pty.ts';
import type { Backend } from './helpers/lanes.ts';
import { PACK_AGENT_ID, restartableServer, sessionOf, spawnUnder } from './helpers/restartable-server.ts';
import { waitFor } from './helpers/wait-for.ts';

type FirstClassAgent = 'claude-code' | 'codex' | 'antigravity';
type HookedAgent = 'pi';
type MatrixAgent = FirstClassAgent | HookedAgent;
type AgentFixtureMap<Entry> = Record<FirstClassAgent, Entry> & Partial<Record<HookedAgent, Entry>>;
type WaitingExpectation = 'required' | 'forbidden' | 'allowed';

interface UnproducibleScenario {
  unproducible: string;
}

interface ParityScenario {
  name: string;
  expectedFinalState: SessionState;
  expectedCompleteNotifications: number;
  expectedCompleteTransitions?: number;
  waitingNotification: WaitingExpectation;
  fixtureByAgent: AgentFixtureMap<string | UnproducibleScenario>;
  additionalFixtures?: readonly string[];
  requiresCompactionWindow?: boolean;
  requiresClearReset?: boolean;
  requiredSignalsByAgent?: Partial<Record<MatrixAgent, readonly string[]>>;
}

interface ConversationFixture {
  file: string;
  vendorSessionId: string;
}

const FIRST_CLASS_AGENTS: readonly FirstClassAgent[] = ['claude-code', 'codex', 'antigravity'];
const MATRIX_AGENTS: readonly MatrixAgent[] = [...FIRST_CLASS_AGENTS, 'pi'];
const FIXTURE_DIRECTORY = path.join(import.meta.dirname, 'fixtures');
const CONVERSATION_FIXTURE_DIRECTORY = path.join(FIXTURE_DIRECTORY, 'conversation');
const REQUIRED_CONVERSATION_KINDS = ['prompt', 'assistant', 'tool_call', 'tool_result'] as const;
const CONVERSATION_FIXTURE_BY_AGENT: AgentFixtureMap<ConversationFixture | UnproducibleScenario> = {
  'claude-code': { file: 'claude-transcript.jsonl', vendorSessionId: 'd52a3005-05a6-48f3-a913-180b01ff3daf' },
  codex: { file: 'codex-rollout.jsonl', vendorSessionId: '01a1ea8d-3204-7bf3-a022-1aedf182e1dc' },
  antigravity: { file: 'antigravity-transcript.jsonl', vendorSessionId: 'e49c4f93-2b16-498c-ac66-a509a837905c' },
  pi: { file: 'pi-session.jsonl', vendorSessionId: '01a1eaa3-6a11-745a-8f7a-862a3b0fdbe9' },
};
const SPILLED_OUTPUT_FIXTURE_BY_AGENT: AgentFixtureMap<ConversationFixture | UnproducibleScenario> = {
  'claude-code': { file: 'claude-spill.jsonl', vendorSessionId: 'b26ac462-dd87-4b37-bc79-319e6210fc72' },
  codex: { unproducible: 'Codex converts CommandExecution.aggregated_output, the raw command output, which Codex never wraps; its truncation note lives only in the model-facing tool output' },
  antigravity: { file: 'antigravity-spill.jsonl', vendorSessionId: '36aa83a7-4886-494b-80f8-9aafc4c7c16a' },
  pi: { file: 'pi-spill.jsonl', vendorSessionId: '01a1eb36-5519-75b2-ad2e-f67b52e126e9' },
};
const IMAGE_RESULT_FIXTURE_BY_AGENT: AgentFixtureMap<ConversationFixture | UnproducibleScenario> = {
  'claude-code': { file: 'claude-image-result.jsonl', vendorSessionId: 'd20d65c5-7daf-4816-98db-8b99bd535ae6' },
  codex: { unproducible: 'Codex writes a viewed image as an ImageView item holding only the file path and puts the bytes on a separate response_item line under another call id, so the converter shows a view_image row without a thumbnail' },
  antigravity: { unproducible: 'Antigravity writes tool results as a text-only content string, so no image bytes exist in its transcript' },
};
const USAGE_FIXTURE_BY_AGENT: AgentFixtureMap<ConversationFixture | UnproducibleScenario> = {
  'claude-code': CONVERSATION_FIXTURE_BY_AGENT['claude-code'],
  codex: CONVERSATION_FIXTURE_BY_AGENT.codex,
  antigravity: CONVERSATION_FIXTURE_BY_AGENT.antigravity,
};
const STARTUP_READY_FIXTURE_BY_AGENT: AgentFixtureMap<string | UnproducibleScenario> = {
  'claude-code': { unproducible: 'Claude Code reports input readiness through its SessionStart hook, not its terminal output, which the control-chat startup hook tests pin' },
  codex: 'v2-codex-startup-ready.jsonl',
  antigravity: 'v2-antigravity-startup-ready.jsonl',
};
const STARTUP_READY_RECORD_BY_FIXTURE: Readonly<Record<string, number>> = {
  'v2-codex-startup-ready.jsonl': 0,
  'v2-antigravity-startup-ready.jsonl': 13,
};
const SPILL_WRAPPER_TEXT = /persisted-output|Output too large|output_path|\[preview: chars \[0,|Full output:|truncated due to being too long/;
const PROBE_FIXTURE_RECORD_SPACING_MS = 1000;
const HEADER_READ_BYTES = 4096;

const PARITY_SCENARIOS: readonly ParityScenario[] = [
  {
    name: 'turn-complete',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'forbidden',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-turn-complete.jsonl', codex: 'v2-codex-turn-complete.jsonl', antigravity: 'v2-antigravity-turn-complete.jsonl', pi: 'v2-pi-turn-complete.jsonl' },
    additionalFixtures: ['v2-codex-posttooluse-bash.jsonl'],
  },
  {
    name: 'permission-wait',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'required',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-permission-wait.jsonl', codex: 'v2-codex-permission-wait.jsonl', antigravity: 'v2-antigravity-approval-turn.jsonl', pi: 'v2-pi-approval-turn.jsonl' },
    additionalFixtures: ['v2-antigravity-mcp-tool.jsonl'],
  },
  {
    name: 'plan-wait',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'required',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-plan-wait.jsonl', codex: 'v2-codex-plan-wait.jsonl', antigravity: 'v2-antigravity-plan-wait.jsonl', pi: 'v2-pi-plan-wait.jsonl' },
  },
  {
    name: 'sign-in-wait',
    expectedFinalState: STATES.WAITING,
    expectedCompleteNotifications: 0,
    waitingNotification: 'required',
    fixtureByAgent: {
      'claude-code': 'v2-claude-code-sign-in-wait.jsonl',
      codex: { unproducible: 'Codex 0.169.0 has no hook that reports a failed login, and its terminal text may not be read' },
      antigravity: { unproducible: 'Antigravity agy 1.5.12 has no login command and no hook that reports a failed login' },
    },
  },
  {
    name: 'rate-limit-wait',
    expectedFinalState: STATES.WAITING,
    expectedCompleteNotifications: 0,
    waitingNotification: 'required',
    fixtureByAgent: {
      'claude-code': 'v2-claude-code-rate-limit-wait.jsonl',
      codex: { unproducible: 'Codex 0.169.0 has no hook that reports a stop on a rate or plan limit, no rollout on the recording machine carries a non-null rate_limit_reached_type, and a rate or plan limit cannot be reached on demand' },
      antigravity: { unproducible: 'Antigravity agy 1.5.12 has no hook that reports a stop on a rate or plan limit, and a rate or plan limit cannot be reached on demand' },
    },
  },
  {
    name: 'background-stall-wait',
    expectedFinalState: STATES.WAITING,
    expectedCompleteNotifications: 0,
    waitingNotification: 'required',
    fixtureByAgent: {
      'claude-code': 'v2-claude-code-background-stall-wait.jsonl',
      codex: { unproducible: 'Codex 0.169.0: a background agent that never reports its stop cannot be produced on demand, and the one recorded case came from a Claude Code usage dialog' },
      antigravity: { unproducible: 'Antigravity agy 1.5.12: a background agent that never reports its stop cannot be produced on demand, and the one recorded case came from a Claude Code usage dialog' },
    },
  },
  {
    name: 'structured-question-answered',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'required',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-structured-question-answered.jsonl', codex: 'v2-codex-request-user-input.jsonl', antigravity: 'v2-antigravity-ask-question.jsonl', pi: 'v2-pi-ask-question.jsonl' },
  },
  {
    name: 'idle-compaction',
    expectedFinalState: STATES.IDLE,
    expectedCompleteNotifications: 0,
    waitingNotification: 'forbidden',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-idle-compaction.jsonl', codex: 'v2-codex-compaction.jsonl', antigravity: { unproducible: 'agy has no compaction command and emits no hook when it compacts on its own' }, pi: 'v2-pi-idle-compaction.jsonl' },
    requiresCompactionWindow: true,
  },
  {
    name: 'subagent-gates-completion',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'allowed',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-subagent-gates-completion.jsonl', codex: 'v2-codex-subagent.jsonl', antigravity: 'v2-antigravity-subagent.jsonl', pi: 'v2-pi-subagent.jsonl' },
    requiredSignalsByAgent: { 'claude-code': ['subagent-start', 'subagent-stop'], codex: ['subagent-start', 'subagent-stop'], antigravity: ['subagent-start', 'subagent-stop'] },
  },
  {
    name: 'session-clear',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 2,
    waitingNotification: 'forbidden',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-session-clear.jsonl', codex: 'v2-codex-session-clear.jsonl', antigravity: 'v2-antigravity-session-clear.jsonl', pi: 'v2-pi-session-clear.jsonl' },
    requiresClearReset: true,
  },
  {
    name: 'model-setup-turn',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'forbidden',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-model-setup-turn.jsonl', codex: 'v2-codex-model-setup-turn.jsonl', antigravity: 'v2-antigravity-model-setup-turn.jsonl', pi: 'v2-pi-model-setup-turn.jsonl' },
  },
  {
    name: 'whiteboard-prompt-context',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'forbidden',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-whiteboard-prompt-context.jsonl', codex: 'v2-codex-whiteboard-prompt-context.jsonl', antigravity: 'v2-antigravity-whiteboard-prompt-context.jsonl', pi: 'v2-pi-whiteboard-prompt-context.jsonl' },
  },
  {
    name: 'background-self-wake',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    expectedCompleteTransitions: 1,
    waitingNotification: 'allowed',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-background-self-wake.jsonl', codex: 'v2-codex-background-self-wake.jsonl', antigravity: 'v2-antigravity-background-self-wake.jsonl', pi: 'v2-pi-background-self-wake.jsonl' },
  },
  {
    name: 'pack-agent-context-skills',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'allowed',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-pack-agent-context-skills.jsonl', codex: 'v2-codex-pack-agent-context-skills.jsonl', antigravity: 'v2-antigravity-pack-agent-context-skills.jsonl', pi: 'v2-pi-pack-agent-context-skills.jsonl' },
  },
  {
    name: 'pack-mcp-servers',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'allowed',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-pack-mcp-servers.jsonl', codex: 'v2-codex-pack-mcp-servers.jsonl', antigravity: 'v2-antigravity-pack-mcp-servers.jsonl' },
  },
  {
    name: 'resume-continue',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'forbidden',
    fixtureByAgent: { 'claude-code': 'v2-claude-code-resume-continue.jsonl', codex: 'v2-codex-resume-continue.jsonl', antigravity: 'v2-antigravity-resume-continue.jsonl', pi: 'v2-pi-resume-continue.jsonl' },
  },
  {
    name: 'mid-turn-notice',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'forbidden',
    fixtureByAgent: {
      'claude-code': 'v2-claude-code-mid-turn-notice.jsonl',
      codex: 'v2-codex-mid-turn-notice.jsonl',
      antigravity: 'v2-antigravity-mid-turn-notice.jsonl',
    },
  },
  {
    name: 'late-stop-after-chat-delivery',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'forbidden',
    fixtureByAgent: {
      'claude-code': { unproducible: 'no Claude Code capture holds a Chat delivery followed by a Stop with no turn of its own; tests/control-chat.test.ts composes that order from recorded Stops' },
      codex: { unproducible: 'no Codex capture holds a Chat delivery followed by a Stop with no turn of its own' },
      antigravity: { unproducible: 'no Antigravity capture holds a Chat delivery followed by a Stop with no turn of its own' },
    },
  },
  {
    name: 'chat-message-empties-input-box',
    expectedFinalState: STATES.COMPLETE,
    expectedCompleteNotifications: 1,
    waitingNotification: 'forbidden',
    fixtureByAgent: {
      'claude-code': { unproducible: 'the input box is drawn by the agent and never read from the screen; a hand probe of Claude Code 2.1.332 on 2026-11-30 saw Ctrl+E and Ctrl+U empty a three-line box, and tests/control-chat.test.ts pins the keys sent' },
      codex: { unproducible: 'the input box is drawn by the agent and never read from the screen; a hand probe of Codex on 2026-11-30 saw Ctrl+E and Ctrl+U empty a three-line box' },
      antigravity: { unproducible: 'the input box is drawn by the agent and never read from the screen; a hand probe of Antigravity agy on 2026-11-30 saw Ctrl+E and Ctrl+U empty a three-line box' },
    },
  },
];

const FIXTURES_PINNED_ELSEWHERE: ReadonlySet<string> = new Set([
  'v2-codex-approval-turn.jsonl',
  'v2-claude-code-command-hint.jsonl',
  'v2-codex-command-hint.jsonl',
  'v2-complete-stop.jsonl',
  'v2-conflict-title-ready-then-notify.jsonl',
  'v2-background-monitor-stop.jsonl',
  'v2-waiting-permission.jsonl',
  'v2-waiting-plan.jsonl',
  'v2-question-answered.jsonl',
  'v2-idle-compaction.jsonl',
  'v2-mid-turn-compaction.jsonl',
  'v2-mid-turn-compaction-interrupt.jsonl',
  'v2-mid-turn-compaction-then-interrupt.jsonl',
  'v2-sessionstart-clear.jsonl',
  'v2-late-stop-permission-answered.jsonl',
]);

interface FixtureHeader {
  isRecording: boolean;
  agent: string | null;
}

function readFixtureHeader(fixtureFile: string): FixtureHeader {
  const descriptor = fs.openSync(path.join(FIXTURE_DIRECTORY, fixtureFile), 'r');
  const buffer = Buffer.alloc(HEADER_READ_BYTES);
  const bytesRead = fs.readSync(descriptor, buffer, 0, HEADER_READ_BYTES, 0);
  fs.closeSync(descriptor);
  const firstLine = buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0] ?? '';
  const header: unknown = JSON.parse(firstLine);
  if (typeof header !== 'object' || header === null || !('type' in header) || header.type !== 'header') return { isRecording: false, agent: null };
  return { isRecording: true, agent: 'agent' in header && typeof header.agent === 'string' ? header.agent : null };
}

function isFirstClassAgent(agent: string): agent is FirstClassAgent {
  return FIRST_CLASS_AGENTS.some((firstClassAgent) => firstClassAgent === agent);
}

function fixturesReplayedByMatrix(): Set<string> {
  const replayedFixtures = new Set<string>();
  for (const scenario of PARITY_SCENARIOS) {
    for (const fixture of Object.values(scenario.fixtureByAgent)) if (typeof fixture === 'string') replayedFixtures.add(fixture);
    for (const fixture of scenario.additionalFixtures ?? []) replayedFixtures.add(fixture);
  }
  for (const fixture of Object.values(STARTUP_READY_FIXTURE_BY_AGENT)) if (typeof fixture === 'string') replayedFixtures.add(fixture);
  return replayedFixtures;
}

function assertScenarioOutcome(scenario: ParityScenario, fixture: string, t: TestContext, agent?: MatrixAgent): void {
  const outcome = replayThroughSession(fixture, t, { minimumGapMs: PROBE_FIXTURE_RECORD_SPACING_MS });
  const completeNotifications = outcome.notifications.filter((category) => category === 'complete').length;
  const hasWaitingNotification = outcome.notifications.includes('waiting');
  assert.equal(outcome.finalState, scenario.expectedFinalState, `notifications: ${outcome.notifications.join(', ')}`);
  assert.equal(completeNotifications, scenario.expectedCompleteNotifications, `notifications: ${outcome.notifications.join(', ')}`);
  if (scenario.expectedCompleteTransitions !== undefined) {
    const completeTransitions = outcome.transitions.filter((state) => state === STATES.COMPLETE).length;
    assert.equal(completeTransitions, scenario.expectedCompleteTransitions, `transitions: ${outcome.transitions.join(', ')}`);
  }
  if (scenario.waitingNotification === 'required') assert.ok(hasWaitingNotification, 'the card never showed the wait');
  if (scenario.waitingNotification === 'forbidden') assert.ok(!hasWaitingNotification, 'the card showed a wait the scenario never had');
  if (scenario.requiresClearReset) assert.ok(outcome.taskTitleResets > 0, 'the clear never reset the session');
  for (const signal of agent ? scenario.requiredSignalsByAgent?.[agent] ?? [] : []) assert.ok(outcome.hookSignals.includes(signal), `no ${signal} signal reached the session`);
  if (!scenario.requiresCompactionWindow) return;
  const compactingByEvent = outcome.compactingAfterEvent.map(({ event, isCompacting }) => ({ event: event.toLowerCase(), isCompacting }));
  assert.ok(compactingByEvent.some(({ event, isCompacting }) => event === 'precompact' && isCompacting), 'PreCompact never opened the compaction window');
  assert.equal(compactingByEvent.findLast(({ event }) => event === 'postcompact')?.isCompacting, false, 'PostCompact never closed the compaction window');
}

for (const scenario of PARITY_SCENARIOS) {
  for (const agent of MATRIX_AGENTS) {
    const fixture = scenario.fixtureByAgent[agent];
    if (fixture === undefined) continue;
    if (typeof fixture !== 'string') {
      if (isFirstClassAgent(agent)) test(`${scenario.name} on ${agent}`, { skip: fixture.unproducible }, () => {});
      continue;
    }
    test(`${scenario.name} on ${agent}`, (t) => {
      assert.equal(readFixtureHeader(fixture).agent, agent, `${fixture} header names another agent`);
      assertScenarioOutcome(scenario, fixture, t, agent);
    });
  }
  for (const fixture of scenario.additionalFixtures ?? []) {
    test(`${scenario.name} on ${fixture}`, (t) => assertScenarioOutcome(scenario, fixture, t));
  }
}

function recordedTerminalOutput(fixtureFile: string): string[] {
  return fs.readFileSync(path.join(FIXTURE_DIRECTORY, fixtureFile), 'utf8').split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line)).filter((record) => record.type === 'data').map((record) => record.data);
}

async function settleChatDelivery(t: TestContext): Promise<void> {
  t.mock.timers.tick(0);
  for (let round = 0; round < 5; round++) await new Promise((resolve) => setImmediate(resolve));
}

for (const agent of MATRIX_AGENTS) {
  const fixture = STARTUP_READY_FIXTURE_BY_AGENT[agent];
  if (fixture === undefined) continue;
  if (typeof fixture !== 'string') {
    if (isFirstClassAgent(agent)) test(`a Chat message to a starting session waits until the agent can take input on ${agent}`, { skip: fixture.unproducible }, () => {});
    continue;
  }
  test(`a Chat message to a starting session waits until the agent can take input on ${agent}`, async (t) => {
    assert.equal(readFixtureHeader(fixture).agent, agent, `${fixture} header names another agent`);
    const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-startup-ready-'));
    const ptyWrites: string[] = [];
    const session = new Session({ id: `startup-ready-${agent}`, name: agent, path: projectPath, agent, ptySpawn: () => capturingPty(ptyWrites) });
    t.after(() => {
      session.destroy();
      fs.rmSync(projectPath, { recursive: true, force: true });
    });
    await session.start();
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    session.queueChatMessage('Sent while the agent was starting');
    const readyRecord = STARTUP_READY_RECORD_BY_FIXTURE[fixture];
    for (const [recordIndex, output] of recordedTerminalOutput(fixture).entries()) {
      session._handlePtyData(output);
      await settleChatDelivery(t);
      const hasTypedMessage = ptyWrites.some((write) => write.includes('Sent while the agent was starting'));
      if (recordIndex < (readyRecord ?? 0)) {
        assert.equal(session.state, STATES.STARTING, `left starting at record ${recordIndex}, before the agent could take input`);
        assert.ok(!hasTypedMessage, `typed the message at record ${recordIndex}, before the agent could take input`);
        continue;
      }
      if (recordIndex !== readyRecord) continue;
      assert.notEqual(session.state, STATES.STARTING, `still starting at record ${recordIndex}, where the agent takes input`);
      assert.ok(hasTypedMessage, `held the message past record ${recordIndex}, where the agent takes input`);
    }
    for (let elapsedMs = 0; elapsedMs < 2000; elapsedMs += 100) {
      t.mock.timers.tick(100);
      await settleChatDelivery(t);
    }
    assert.ok(ptyWrites.some((write) => write.includes('Sent while the agent was starting')), 'the message never reached the agent');
  });
}

test('every fixture pinned elsewhere still exists', () => {
  for (const fixture of FIXTURES_PINNED_ELSEWHERE) assert.ok(fs.existsSync(path.join(FIXTURE_DIRECTORY, fixture)), `${fixture} is missing`);
});

test('every first-class v2 recording sits in a parity row or a test that asserts it', () => {
  assert.deepEqual(BUILT_IN_AGENTS.filter(({ tier }) => tier === 'first-class').map(({ adapter }) => adapter.id), [...FIRST_CLASS_AGENTS]);
  const replayedFixtures = fixturesReplayedByMatrix();
  const unplacedFixtures = fs.readdirSync(FIXTURE_DIRECTORY)
    .filter((fixture) => fixture.startsWith('v2-') && fixture.endsWith('.jsonl'))
    .filter((fixture) => !replayedFixtures.has(fixture) && !FIXTURES_PINNED_ELSEWHERE.has(fixture))
    .filter((fixture) => {
      const header = readFixtureHeader(fixture);
      return header.isRecording && (header.agent === null || isFirstClassAgent(header.agent));
    });
  assert.deepEqual(unplacedFixtures, []);
});

function testOnEachAgent(name: string, fixtureByAgent: AgentFixtureMap<ConversationFixture | UnproducibleScenario>, run: (agent: MatrixAgent, fixture: ConversationFixture) => void): void {
  for (const agent of MATRIX_AGENTS) {
    const fixture = fixtureByAgent[agent];
    if (fixture === undefined) continue;
    if ('unproducible' in fixture) test(`${name} on ${agent}`, { skip: fixture.unproducible }, () => {});
    if (!('unproducible' in fixture)) test(`${name} on ${agent}`, () => run(agent, fixture));
  }
}

function convertedConversation(agent: MatrixAgent, fixture: ConversationFixture): unknown[] {
  const lines = fs.readFileSync(path.join(CONVERSATION_FIXTURE_DIRECTORY, fixture.file), 'utf8').split('\n').filter((line) => line.length > 0);
  const transcriptSource = transcriptSourceOf(agent);
  if (transcriptSource) return lines.flatMap((line) => transcriptSource.recordsFromLine(line, { vendorSessionId: fixture.vendorSessionId, now: 0 }));
  assert.fail(`${agent} has no conversation source`);
}

testOnEachAgent('conversation records', CONVERSATION_FIXTURE_BY_AGENT, (agent, fixture) => {
  const records = convertedConversation(agent, fixture).map((record) => TraceRecord.parse(record));
  const kinds = new Set(records.map((record) => record.kind));
  for (const kind of REQUIRED_CONVERSATION_KINDS) assert.ok(kinds.has(kind), `${agent} produced no ${kind} record`);
  const toolCallIds = new Set(records.flatMap((record) => record.kind === 'tool_call' ? [record.toolUseId] : []));
  assert.ok(records.some((record) => record.kind === 'tool_result' && toolCallIds.has(record.toolUseId)), `${agent} paired no tool_result to a tool_call`);
});

testOnEachAgent('tool-result images', IMAGE_RESULT_FIXTURE_BY_AGENT, (agent, fixture) => {
  const records = convertedConversation(agent, fixture).map((record) => TraceRecord.parse(record));
  const imageResults = records.filter((record) => record.kind === 'tool_result' && (record.images?.length ?? 0) > 0);
  assert.ok(imageResults.length > 0, `${agent} produced no tool_result with images`);
  assert.ok(records.every((record) => record.kind !== 'tool_result' || !record.content.includes('base64')), `${agent} left image bytes in a tool_result body`);
  assert.ok(records.some((record) => record.kind === 'attachments' && record.fromTranscript === true), `${agent} dropped the image pasted into its prompt`);
});

const SLASH_COMMAND_FIXTURE_BY_AGENT: AgentFixtureMap<ConversationFixture | UnproducibleScenario> = {
  'claude-code': { file: 'claude-commands.jsonl', vendorSessionId: 'd086de86-7fcd-40b7-8b9c-fe3b3857e5cd' },
  codex: { unproducible: 'No Codex rollout on the capture host holds a typed slash command; the Codex TUI runs /model, /status and /diff itself and writes no rollout item for them' },
  antigravity: { unproducible: 'None of the 265 USER_INPUT steps in the 141 Antigravity transcripts on the capture host holds a slash command, and no step type (GENERIC, PLANNER_RESPONSE, USER_INPUT, SYSTEM_MESSAGE, EPHEMERAL_MESSAGE, CHECKPOINT) records one' },
};

testOnEachAgent('typed slash commands', SLASH_COMMAND_FIXTURE_BY_AGENT, (agent, fixture) => {
  const records = convertedConversation(agent, fixture).map((record) => TraceRecord.parse(record));
  assert.ok(records.some((record) => record.kind === 'expansion' && record.text.includes('<command-name>/login</command-name>')), `${agent} dropped the typed command`);
  assert.ok(records.some((record) => record.kind === 'command-output' && record.text === 'Login interrupted'), `${agent} dropped the command output`);
  assert.ok(records.some((record) => record.kind === 'command-output' && record.text === 'Login successful'), `${agent} dropped the output of a command written as a system line`);
  assert.equal(records.filter((record) => record.kind === 'expansion' && record.text.includes('<command-name>/login</command-name>')).length, 2, `${agent} dropped a /login written as a user or system line`);
  const quotedTagPrompt = JSON.stringify({ type: 'user', uuid: 'quoted-tag', sessionId: fixture.vendorSessionId, timestamp: '2026-10-30T13:56:00.000Z', message: { role: 'user', content: 'Why does Chat drop this line? <command-name>/clear</command-name>' } });
  const quotedRecords = transcriptSourceOf(agent)?.recordsFromLine(quotedTagPrompt, { vendorSessionId: fixture.vendorSessionId, now: 0 }) ?? [];
  assert.deepEqual(quotedRecords.map((record) => record.kind), ['prompt'], `${agent} read a prompt quoting a command tag as a typed command`);
  assert.ok(records.every((record) => record.kind !== 'prompt' && record.kind !== 'raw'), `${agent} turned a command line into a prompt or raw record`);
});

const COMPACTION_FIXTURE_BY_AGENT: AgentFixtureMap<ConversationFixture | UnproducibleScenario> = {
  'claude-code': { file: 'claude-system-events.jsonl', vendorSessionId: 'd20d65c5-7daf-4816-98db-8b99bd535ae6' },
  codex: { file: 'codex-compaction.jsonl', vendorSessionId: '01a11562-2d1f-7050-b101-621264c08ce9' },
  antigravity: { file: 'antigravity-compaction.jsonl', vendorSessionId: '509ff452-883c-4f61-95c9-ddc2042dddec' },
};

testOnEachAgent('compaction', COMPACTION_FIXTURE_BY_AGENT, (agent, fixture) => {
  const records = convertedConversation(agent, fixture).map((record) => TraceRecord.parse(record));
  assert.ok(records.some((record) => record.kind === 'compaction'), `${agent} dropped the compaction`);
});

const AGENT_ERROR_FIXTURE_BY_AGENT: AgentFixtureMap<ConversationFixture | UnproducibleScenario> = {
  'claude-code': { file: 'claude-system-events.jsonl', vendorSessionId: 'd20d65c5-7daf-4816-98db-8b99bd535ae6' },
  codex: { unproducible: 'None of the 847 Codex rollouts on the capture host holds an error or stream_error item; Codex shows API errors and retries only in its TUI' },
  antigravity: { unproducible: 'Antigravity transcripts never record an API error or retry step; a turn that fails reports its error only in the Stop hook payload, which tests/trace-wiring.test.ts replays' },
};

testOnEachAgent('agent API errors and retries', AGENT_ERROR_FIXTURE_BY_AGENT, (agent, fixture) => {
  const records = convertedConversation(agent, fixture).map((record) => TraceRecord.parse(record));
  const errors = records.filter((record) => record.kind === 'agent-error');
  assert.ok(errors.some((record) => record.retryInMs !== null && record.attempt !== null), `${agent} dropped the retry`);
  assert.ok(errors.some((record) => record.retryInMs === null && record.text.startsWith('API Error')), `${agent} dropped the API error reply`);
  assert.ok(records.every((record) => record.kind !== 'assistant'), `${agent} showed an API error as a reply`);
});

const HOOK_MESSAGE_FIXTURE_BY_AGENT: AgentFixtureMap<ConversationFixture | UnproducibleScenario> = {
  'claude-code': { file: 'claude-hooks.jsonl', vendorSessionId: 'f0fa2e5d-c713-410b-bbca-9c6c549345f6' },
  codex: { unproducible: 'None of the 847 Codex rollouts on the capture host holds a hook message; the rollout item types are messages, reasoning, tool calls, compaction and token counts' },
  antigravity: { unproducible: 'None of the 141 Antigravity transcripts on the capture host records a hook step' },
};

testOnEachAgent('hook messages', HOOK_MESSAGE_FIXTURE_BY_AGENT, (agent, fixture) => {
  const hookMessages = convertedConversation(agent, fixture).map((record) => TraceRecord.parse(record)).filter((record) => record.kind === 'hook-message');
  assert.deepEqual(hookMessages.map((record) => [record.hookEvent, record.toolName, record.isError]), [['Stop', null, false], ['PostToolUse', 'Edit', true], ['Stop', null, true]]);
  assert.ok(hookMessages.every((record) => record.text.length > 0), `${agent} dropped a hook message text`);
});

const PERMISSION_MODE_FIXTURE_BY_AGENT: AgentFixtureMap<ConversationFixture | UnproducibleScenario> = {
  'claude-code': { file: 'claude-permission-mode.jsonl', vendorSessionId: '46110dc0-886a-4d0d-ba14-24fa6ee56690' },
  codex: { unproducible: 'Codex records its approval policy on turn_context lines, which the Codex converter does not read' },
  antigravity: { unproducible: 'Antigravity transcript steps carry no permission mode field' },
};

testOnEachAgent('permission mode', PERMISSION_MODE_FIXTURE_BY_AGENT, (agent, fixture) => {
  const records = convertedConversation(agent, fixture).map((record) => TraceRecord.parse(record));
  assert.deepEqual(records.map((record) => (record.kind === 'permission-mode' ? record.mode : record.kind)), ['plan']);
});

function parsedUsageEntries(agent: MatrixAgent, fixture: ConversationFixture): UsageEntry[] {
  const fixturePath = path.join(CONVERSATION_FIXTURE_DIRECTORY, fixture.file);
  const lines = fs.readFileSync(fixturePath, 'utf8').split('\n').filter((line) => line.length > 0);
  const entries: UsageEntry[] = [];
  const codexState = createCodexUsageState();
  const syntheticAntigravityPath = path.join('brain', fixture.vendorSessionId, '.system_generated', 'logs', 'transcript.jsonl');
  for (const line of lines) {
    if (agent === 'claude-code') {
      const entry = parseUsageLine(line);
      if (entry) entries.push(entry);
      continue;
    }
    if (agent === 'codex') {
      const entry = parseCodexUsageLine(line, codexState);
      if (entry) entries.push({ ...entry, sessionId: fixture.vendorSessionId });
      continue;
    }
    if (agent === 'antigravity') {
      const entry = parseAntigravityUsageLine(line, syntheticAntigravityPath);
      if (entry) entries.push(entry);
    }
  }
  return entries;
}

test('usage parsing covers every first-class agent', () => {
  for (const agent of MATRIX_AGENTS) {
    const fixture = USAGE_FIXTURE_BY_AGENT[agent];
    if (fixture === undefined) continue;
    if ('unproducible' in fixture) {
      if (isFirstClassAgent(agent)) assert.ok(fixture.unproducible.trim().length > 0, `${agent} unproducible reason is empty`);
      continue;
    }
    const entries = parsedUsageEntries(agent, fixture);
    assert.ok(entries.length > 0, `${agent} fixture produced no usage entries`);
    for (const entry of entries) {
      assert.ok(Number.isFinite(entry.timestampMs), `${agent} entry missing timestampMs`);
      assert.ok(entry.input + entry.output + entry.cacheRead + entry.cacheCreate > 0, `${agent} entry has zero tokens`);
      if (agent !== 'codex') assert.ok(entry.model, `${agent} entry missing model`);
    }
  }
});

testOnEachAgent('a spilled tool output keeps what the tool printed, not the save-to-file wrapper,', SPILLED_OUTPUT_FIXTURE_BY_AGENT, (agent, fixture) => {
  const toolResults = convertedConversation(agent, fixture).map((record) => TraceRecord.parse(record)).flatMap((record) => record.kind === 'tool_result' ? [record] : []);
  assert.equal(toolResults.length, 1, `${agent} produced no tool_result from its spilled output`);
  const [toolResult] = toolResults;
  assert.doesNotMatch(toolResult?.content ?? '', SPILL_WRAPPER_TEXT);
  assert.match(toolResult?.content ?? '', /\d+\r?\n\d+\r?\n/);
  assert.equal(toolResult?.truncated, true);
});

for (const agent of ['codex', 'antigravity']) {
  test(`a pack cannot put a worker on ${agent}, which has no proven way to hold an unattended run to reading the web and GitHub`, () => {
    const worker = { id: 'study', label: 'Study', prompt: 'study.md', access: 'research' };
    assert.equal(PackWorkers.safeParse([worker]).success, true);
    assert.equal(PackWorkers.safeParse([{ ...worker, agent }]).success, false);
  });
}

const RESTARTED_AGENTS = [
  { agent: 'claude-code', commandName: 'claude', version: '2.1.0 (Claude Code)', resumeFlag: '--resume' },
  { agent: 'codex', commandName: 'codex', version: 'codex-cli 0.174.0', resumeFlag: 'resume' },
  { agent: 'antigravity', commandName: 'agy', version: '1.5.9', resumeFlag: '--conversation' },
].map((restarted) => ({ ...restarted, fixturePath: path.join(FIXTURE_DIRECTORY, `v2-${restarted.agent}-resume-continue.jsonl`) }));

const EVERY_AGENT_DEADLINE_MS = 30_000;

async function everyAgentMidTurn(testContext: TestContext) {
  assert.deepEqual(RESTARTED_AGENTS.map(({ agent }) => agent), [...FIRST_CLASS_AGENTS]);
  const { launches, boot, stop } = await restartableServer(testContext, (binFolder) => installCapturedAgents(binFolder, RESTARTED_AGENTS), PACK_AGENT_ID);
  const before = await boot();
  const lead = sessionOf(before, 'lead');
  await lead.start();
  const childIdByAgent = new Map<string, string>();
  for (const { agent } of RESTARTED_AGENTS) childIdByAgent.set(agent, await spawnUnder(before, lead, { name: agent, prompt: 'Build the index', agent }));
  const childOf = (backend: Backend, agent: string) => sessionOf(backend, childIdByAgent.get(agent) ?? agent);
  await waitFor(() => RESTARTED_AGENTS.every(({ agent }) => childOf(before, agent).state === STATES.RUNNING) && launches().length === RESTARTED_AGENTS.length, 'every agent is mid-turn', EVERY_AGENT_DEADLINE_MS);
  return { before, launches, boot, stop, childOf };
}

test('any first-class agent keeps running through a server restart, takes typing from the next server and finishes its turn there', async (t) => {
  const { before, launches, boot, stop, childOf } = await everyAgentMidTurn(t);
  const pidsOn = (backend: Backend) => RESTARTED_AGENTS.map(({ agent }) => childOf(backend, agent)._liveAgentHandle()?.pid);
  const pidsBefore = pidsOn(before);
  await stop({ keepsAgents: true });

  const after = await boot();
  await waitFor(() => RESTARTED_AGENTS.every(({ agent }) => childOf(after, agent).hasLivePty), 'every agent is back', EVERY_AGENT_DEADLINE_MS);
  assert.deepEqual(pidsOn(after), pidsBefore);
  for (const { agent } of RESTARTED_AGENTS) {
    assert.equal(childOf(after, agent).state, STATES.RUNNING, `${agent} is still mid-turn`);
    childOf(after, agent).write('finish the turn\r');
  }
  await waitFor(() => RESTARTED_AGENTS.every(({ agent }) => childOf(after, agent).state === STATES.COMPLETE), 'every agent finished its turn on the next server', EVERY_AGENT_DEADLINE_MS);
  assert.equal(launches().length, RESTARTED_AGENTS.length, 'no agent was launched again');
});

test('a session spawned on any first-class agent opens its captured conversation and finishes its turn after a stop ended it', async (t) => {
  const { launches, boot, stop, childOf } = await everyAgentMidTurn(t);
  await stop();

  const after = await boot();
  await waitFor(() => RESTARTED_AGENTS.every(({ agent }) => childOf(after, agent).state === STATES.COMPLETE) && launches().length === 2 * RESTARTED_AGENTS.length, 'every agent finished its turn after the restart', EVERY_AGENT_DEADLINE_MS);
  for (const { agent, resumeFlag } of RESTARTED_AGENTS) {
    const [first, second] = launches().filter((launch) => launch.agent === agent);
    assert.ok(!first.words.includes(resumeFlag), `${agent} starts a new conversation first`);
    assert.equal(second.words[second.words.indexOf(resumeFlag) + 1], first.conversationId, `${agent} opens the conversation it had`);
    assert.match(second.told.join('\n'), /Glimmervoid restarted while you were working/, `${agent} is told to carry on`);
    assert.deepEqual([...first.unwiredEvents, ...second.unwiredEvents], [], `${agent} reports every captured event through a hook its launch installed`);
  }
});
