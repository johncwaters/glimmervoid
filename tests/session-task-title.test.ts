import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Session } from '../session/sessions.ts';
import { extractPromptTaskTitle, resolveTaskTitle } from '../session/core/task-title-core.ts';
import { createTaskTitleRefiner } from '../server/task-title-refiner.ts';
import type { LaneSpawn } from '../server/lanes/lane-spawn.ts';
import { connectControl, controlDeps, createControlServer } from './helpers/control-harness.ts';
import type { GlimmervoidConfig } from '../server/config-store.ts';

test('custom title control saves and clears without replacing the session and refuses ephemeral sessions', () => {
  const session = new Session({ id: 's1', name: 'project', path: '/project' });
  try {
    const config: GlimmervoidConfig = { projects: [{ id: 's1', name: 'project', path: '/project' }] };
    const sessions = new Map([['s1', session]]);
    const server = createControlServer(controlDeps(config, {
      sessions,
      applyConfigReload: (fresh) => session.setCustomTitle(fresh.projects[0].customTitle ?? null),
    }));
    const connection = connectControl<{ type: string; message?: string }>(server);
    connection.send({ type: 'set-session-title', id: 's1', title: 'Custom' });
    assert.equal(config.projects[0].customTitle, 'Custom');
    assert.equal(session.name, 'Custom');
    assert.equal(sessions.get('s1'), session);
    connection.send({ type: 'set-session-title', id: 's1', title: '' });
    assert.equal(config.projects[0].customTitle, undefined);
    assert.equal(session.name, 'project');
    session.ephemeral = true;
    connection.send({ type: 'set-session-title', id: 's1', title: 'Rejected' });
    assert.equal(config.projects[0].customTitle, undefined);
    assert.equal(connection.sent.at(-1)?.type, 'error');
  } finally {
    session.destroy();
  }
});

test('a fresh Claude restart never rereads the previous conversation transcript title', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'glimmervoid-title-fresh-'));
  const session = new Session({ id: 's1', name: 'project', path: directory });
  try {
    const previousTranscriptPath = path.join(directory, 'previous.jsonl');
    await writeFile(previousTranscriptPath, '{"type":"ai-title","aiTitle":"Previous conversation task"}\n');
    session._transcriptPath = previousTranscriptPath;
    await session._refreshTranscriptTaskTitle();
    assert.equal(session.name, 'Previous conversation task');
    session._prepareRestart({ fresh: true });
    await session._refreshTranscriptTaskTitle();
    assert.equal(session.name, 'project');
  } finally {
    session.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});

test('sessions retain and emit only the last five cleaned substantive prompts from the lowercased hook route event', () => {
  const session = new Session({ id: 's1', name: 'project', path: '/project' });
  try {
    const emittedPrompts: string[] = [];
    session.on('task-prompt', ({ prompt }: { prompt: string }) => emittedPrompts.push(prompt));
    for (let index = 0; index < 7; index++) {
      session.ingestHookSignal({ event: 'userpromptsubmit', signal: 'resume', source: 'hook', ts: index, payload: { prompt: `\n\n<pasted_content id="x">\nImplement task number ${index}\n</pasted_content id="x">` } });
    }
    session.ingestHookSignal({ event: 'userpromptsubmit', signal: 'resume', source: 'hook', ts: 8, payload: { prompt: 'yes please continue' } });
    assert.equal(emittedPrompts.length, 7);
    assert.deepEqual(session.recentTaskPrompts, emittedPrompts.slice(-5));
    assert.equal(session.name, 'Implement task number 0');
    assert.equal(session.taskTitlePromptRevision, 7);
  } finally {
    session.destroy();
  }
});

test('a later prompt never replaces the settled title, and keep, replace and invalid refinements settle it', () => {
  const session = new Session({ id: 's1', name: 'project', path: '/project', initialPrompt: 'First task prompt' });
  try {
    session.ingestHookSignal({ event: 'UserPromptSubmit', signal: 'resume', source: 'hook', ts: 1, payload: { prompt: 'Latest substantive task prompt' } });
    assert.equal(session.name, 'First task prompt');
    session.applyTaskTitleRefinement({ action: 'keep' });
    assert.equal(session.name, 'First task prompt');
    session.applyTaskTitleRefinement({ action: 'replace', title: 'Refined task title' });
    assert.equal(session.name, 'Refined task title');
    session.ingestHookSignal({ event: 'UserPromptSubmit', signal: 'resume', source: 'hook', ts: 2, payload: { prompt: 'Another substantive task prompt' } });
    assert.equal(session.name, 'Refined task title');
    session.applyTaskTitleRefinement({ action: 'invalid' });
    assert.equal(session.name, 'Refined task title');
    session.setCustomTitle('Custom');
    session.applyTaskTitleRefinement({ action: 'replace', title: 'New refined title' });
    assert.equal(session.name, 'Custom');
    session.setCustomTitle(null);
    assert.equal(session.name, 'New refined title');
  } finally {
    session.destroy();
  }
});

for (const reset of ['clear', 'fresh'] as const) {
  test(`${reset} resets prompt history and refined titles while preserving custom titles`, () => {
    const session = new Session({ id: 's1', name: 'project', path: '/project' });
    try {
      session.ingestHookSignal({ event: 'UserPromptSubmit', signal: 'resume', source: 'hook', ts: 1, payload: { prompt: 'Old substantive task prompt' } });
      session.applyTaskTitleRefinement({ action: 'replace', title: 'Old refined title' });
      session.setCustomTitle('Custom');
      const priorRevision = session.taskTitlePromptRevision;
      if (reset === 'clear') session.ingestHookSignal({ event: 'SessionStart', signal: 'session-start', source: 'hook', ts: 2, payload: { source: 'clear' } });
      if (reset === 'fresh') session._prepareRestart({ fresh: true });
      assert.deepEqual(session.recentTaskPrompts, []);
      assert.ok(session.taskTitlePromptRevision > priorRevision);
      assert.equal(session.name, 'Custom');
      session.setCustomTitle(null);
      assert.equal(session.name, 'project');
    } finally {
      session.destroy();
    }
  });
}

test('a startup SessionStart with a new id never replaces the saved conversation on a blank spawn, but counts as a clear after a prompt', () => {
  const savedConversationId = 'session_saved-conversation-0001';
  const session = new Session({ id: 's-startup-clear', name: 'project', path: '/project', agent: 'codex', resumeSessionId: savedConversationId });
  try {
    let taskTitleResets = 0;
    session.on('task-title-reset', () => { taskTitleResets += 1; });
    session.ingestHookSignal({ signal: 'session-start', source: 'hook', ts: 0, event: 'SessionStart', payload: { session_id: 'session_blank-spawn-0000001', source: 'startup' } });
    assert.equal(session._resumeSessionId, savedConversationId);
    assert.equal(taskTitleResets, 0);
    session.ingestHookSignal({ signal: 'resume', source: 'hook', ts: 0, event: 'UserPromptSubmit', payload: { session_id: savedConversationId, prompt: 'hello there' } });
    session.ingestHookSignal({ signal: 'session-start', source: 'hook', ts: 0, event: 'SessionStart', payload: { session_id: 'session_after-clear-0000001', source: 'startup' } });
    assert.equal(session._resumeSessionId, 'session_after-clear-0000001');
    assert.equal(taskTitleResets, 1);
  } finally {
    session.destroy();
  }
});

const hasLoneSurrogate = (text: string | null | undefined) => /\p{Surrogate}/u.test(text ?? '');

test('prompt and resolved task titles never cut an astral character in half', () => {
  const astralCharacter = String.fromCodePoint(0x1F600);
  const promptTitle = extractPromptTaskTitle('a'.repeat(56) + astralCharacter + 'b'.repeat(24));
  const resolvedTitle = resolveTaskTitle({ promptTitle: 'x'.repeat(119) + astralCharacter }).taskTitle;
  assert.ok(promptTitle);
  assert.ok(resolvedTitle);
  assert.equal(hasLoneSurrogate(promptTitle), false);
  assert.equal(hasLoneSurrogate(resolvedTitle), false);
});

test('a refined title may start with the session name, since a session row shows the title alone', async () => {
  const session = new Session({ id: 's1', name: 'Markdown editor', path: '/project' });
  const refiner = createTaskTitleRefiner({
    getConfig: () => ({}),
    spawnLane: async ({ cwd }) => { await writeFile(path.join(cwd, 'task-title-result.json'), JSON.stringify({ title: 'Markdown editor WYSIWYG examples' })); },
  });
  try {
    refiner.attachSession(session);
    const titleRefined = new Promise<void>((resolve) => {
      const applyRefinement = session.applyTaskTitleRefinement.bind(session);
      session.applyTaskTitleRefinement = (refinement) => { applyRefinement(refinement); resolve(); };
    });
    session.ingestHookSignal({ event: 'userpromptsubmit', signal: 'resume', source: 'hook', ts: 1, payload: { prompt: 'Show me WYSIWYG examples for the markdown editor' } });
    await titleRefined;
    assert.equal(session.refinedTaskTitle, 'Markdown editor WYSIWYG examples');
  } finally {
    await refiner.stop();
    session.destroy();
  }
});

function titleHarness(laneOutcome: LaneSpawn) {
  const clock = { nowMs: 1_000_000 };
  const laneNames: string[] = [];
  const boardTitles: string[] = [];
  const sessions: Session[] = [];
  const refiner = createTaskTitleRefiner({
    getConfig: () => ({}),
    nowFn: () => clock.nowMs,
    logger: { warn: () => {} },
    retitleBoard: async (_boardId, _provisionalTitle, title) => { boardTitles.push(title); return true; },
    spawnLane: async (options) => {
      laneNames.push(options.name);
      return laneOutcome(options);
    },
  });
  const promptNewSession = () => {
    const session = new Session({ id: `s${sessions.length}`, name: 'project', path: '/project' });
    sessions.push(session);
    refiner.attachSession(session);
    const outcome = new Promise<string>((resolve) => {
      session.applyTaskTitleRefinement = (refinement) => resolve(refinement.action);
    });
    session.ingestHookSignal({ event: 'userpromptsubmit', signal: 'resume', source: 'hook', ts: 1, payload: { prompt: 'Fix the cassette key spacing' } });
    return { outcome };
  };
  const stop = async () => {
    await refiner.stop();
    for (const session of sessions) session.destroy();
  };
  return { refiner, clock, laneNames, boardTitles, promptNewSession, stop };
}

const DEAD_AGENT_TEXT = 'claude-code exited on its own: Invalid API key';

async function writeLaneTitle(cwd: string): Promise<void> {
  await writeFile(path.join(cwd, 'task-title-result.json'), JSON.stringify({ title: 'Named after sign in' }));
}

test('a title agent that dies at launch holds back every title, longer after each failure, and a board made meanwhile is named once the hold ends', async () => {
  let isSignedIn = false;
  const harness = titleHarness(async ({ cwd }) => {
    if (!isSignedIn) return DEAD_AGENT_TEXT;
    await writeLaneTitle(cwd);
    return null;
  });
  try {
    await harness.promptNewSession().outcome;
    assert.equal(harness.laneNames.length, 1);

    harness.clock.nowMs += 30_000;
    harness.promptNewSession();
    harness.clock.nowMs += 31_000;
    await harness.promptNewSession().outcome;
    assert.equal(harness.laneNames.length, 2);

    harness.clock.nowMs += 119_990;
    harness.promptNewSession();
    isSignedIn = true;
    const boardNamed = harness.refiner.nameBoard({ boardId: 'b1', provisionalTitle: 'Board', sessionId: 's0', cardTitle: 'Board', caption: null, sessionName: null });
    await Promise.resolve();
    assert.equal(harness.laneNames.length, 2);
    harness.clock.nowMs += 10;
    await boardNamed;
    assert.deepEqual(harness.boardTitles, ['Named after sign in']);
    assert.equal(await harness.promptNewSession().outcome, 'replace');
    assert.equal(harness.laneNames.length, 4);
  } finally {
    await harness.stop();
  }
});

test('a title written before its agent exits with an error is used and holds nothing back', async () => {
  const harness = titleHarness(async ({ cwd }) => {
    await writeLaneTitle(cwd);
    return DEAD_AGENT_TEXT;
  });
  try {
    assert.equal(await harness.promptNewSession().outcome, 'replace');
    assert.equal(await harness.promptNewSession().outcome, 'replace');
  } finally {
    await harness.stop();
  }
});

test('a title agent that hangs until its deadline holds back the next title', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let markStarted = () => {};
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const harness = titleHarness(({ signal }) => new Promise((resolve) => {
    signal?.addEventListener('abort', () => resolve(null), { once: true });
    markStarted();
  }));
  try {
    const timedOut = harness.promptNewSession().outcome;
    await started;
    t.mock.timers.tick(60_000);
    assert.equal(await timedOut, 'invalid');
    harness.promptNewSession();
    await harness.refiner.stop();
    assert.equal(harness.laneNames.length, 1);
  } finally {
    await harness.stop();
  }
});
