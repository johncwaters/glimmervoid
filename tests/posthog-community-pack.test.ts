import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { ENGINE_STATE_MAX_BYTES, EngineInput, EngineOutput, JOB_OUTPUT_MAX_BYTES } from '../shared/contracts/pack-engine.ts';
import type { EngineEvent } from '../shared/contracts/pack-engine.ts';

const ENGINE_PATH = path.join(import.meta.dirname, '..', 'examples', 'packs', 'posthog-community', 'engine.mjs');
const STARTED_AT_MS = Date.parse('2026-12-01T12:00:00Z');
const HALF_HOUR_MS = 30 * 60 * 1000;
const HIGH_REPORT = { verdict: 'HIGH', goal: 'Send one event', checked: ['docs: capture()'], gaps: [], summary: 'The docs answer it.', draft: { body: 'Call capture().', publicLinks: ['https://posthog.com/docs', 'javascript:alert(1)'] } };

type Entry = { status: string; error: string | null; isUnread: boolean; draft: { body: string; publicLinks: string[] } | null };
type CommunityState = {
  sources: Record<string, { watermark: string | null; error: string | null; waitingFor: string[] }>;
  entries: Record<string, Entry>;
  researchWait: { key: string; reason: string } | null;
};
type RunResult = { output: unknown } | { error: string; isTimedOut?: boolean; missingKeys?: string[] };

function enginePrints(input: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const engine = execFile(process.execPath, [ENGINE_PATH], (error, stdout) => (error === null ? resolve(stdout) : reject(error)));
    engine.stdin?.end(JSON.stringify(input));
  });
}

function startEngine() {
  let savedState: unknown = null;
  let nowMs = STARTED_AT_MS;
  async function send(event: EngineEvent) {
    const answer = EngineOutput.parse(JSON.parse(await enginePrints(EngineInput.parse({ v: 1, nowMs, event, state: savedState, host: { stateMaxBytes: ENGINE_STATE_MAX_BYTES, jobOutputMaxBytes: JOB_OUTPUT_MAX_BYTES } }))));
    savedState = answer.state;
    return { ...answer, started: answer.start.map(({ key }) => key), community: answer.state as CommunityState };
  }
  return {
    send,
    start: (liveRunKeys: string[] = []) => send({ type: 'start', liveRunKeys }),
    act: (type: string, key: string) => send({ type: 'action', action: { type, key } }),
    endRun(run: string, key: string, ended: RunResult) {
      if ('output' in ended) return send({ type: 'run-result', run, key, ok: true, output: ended.output as never });
      return send({ type: 'run-result', run, key, ok: false, error: ended.error, isTimedOut: ended.isTimedOut ?? false, missingKeys: ended.missingKeys ?? [] });
    },
    wakeAfter(elapsedMs: number) {
      nowMs += elapsedMs;
      return send({ type: 'wake' });
    },
  };
}

function printedItem(id: string, minutesAfterStart: number, channel: string | null = null) {
  return { id, title: `Question ${id}`, body: `How does ${id} work?`, url: `https://example.test/${id}`, author: 'Asker', channel, tags: [], createdAt: new Date(STARTED_AT_MS + minutesAfterStart * 60_000).toISOString(), resolved: false };
}

async function startedWithNoBacklog() {
  const engine = startEngine();
  assert.deepEqual((await engine.start()).started, ['poll:forum', 'poll:discord']);
  await engine.endRun('job:forum', 'poll:forum', { output: { items: [printedItem('old', -60)] } });
  const { community } = await engine.endRun('job:discord', 'poll:discord', { output: { items: [] } });
  assert.deepEqual(community.entries, {}, 'questions asked before the pack started are not researched');
  await engine.wakeAfter(HALF_HOUR_MS);
  return engine;
}

async function researching(...minutes: number[]) {
  const engine = await startedWithNoBacklog();
  const answer = await engine.endRun('job:forum', 'poll:forum', { output: { items: minutes.map((minute) => printedItem(`q${minute}`, minute)) } });
  return { engine, answer };
}

test('a new Discord question is judged, researched as untrusted items, and announced only when its draft is worth reading', async () => {
  const engine = await startedWithNoBacklog();
  const judged = await engine.endRun('job:discord', 'poll:discord', { output: { items: [printedItem('ask', 5, 'help'), printedItem('thanks', 6, 'help')] } });
  assert.deepEqual(judged.started, ['judge:discord']);
  assert.deepEqual(judged.community.entries, {});

  const researched = await engine.endRun('worker:judge', 'judge:discord', { output: { questions: ['discord:ask', 'discord:unknown'] } });
  assert.deepEqual(Object.keys(researched.community.entries), ['discord:ask']);
  const [research] = researched.start;
  assert.ok(research !== undefined && 'items' in research);
  assert.equal(research.run, 'worker:research');
  assert.ok(research.items.some((item) => item.text === 'How does ask work?'));

  const ready = await engine.endRun('worker:research', research.key, { output: HIGH_REPORT });
  assert.equal(ready.community.entries['discord:ask']?.status, 'ready');
  assert.deepEqual(ready.community.entries['discord:ask']?.draft?.publicLinks, ['https://posthog.com/docs']);
  assert.equal(ready.notify, 'High confidence community draft ready: Question ask');
  assert.equal(ready.isAttentionRaised, true);
  assert.equal((await engine.send({ type: 'seen', panelId: 'questions' })).isAttentionRaised, false);
  assert.equal((await engine.act('mark-read', 'discord:ask')).community.entries['discord:ask']?.isUnread, false);
});

test('a judge whose answer names no message it was given holds the watermark, so the same messages are judged again', async () => {
  const engine = await startedWithNoBacklog();
  const messages = { output: { items: [printedItem('ask', 5, 'help')] } };
  const judging = await engine.endRun('job:discord', 'poll:discord', messages);
  const failed = await engine.endRun('worker:judge', 'judge:discord', { output: { questions: ['ask'] } });
  assert.equal(failed.community.sources.discord?.watermark, judging.community.sources.discord?.watermark);
  assert.match(failed.community.sources.discord?.error ?? '', /checked again next poll/);
  assert.ok((await engine.wakeAfter(HALF_HOUR_MS)).started.includes('poll:discord'));
  assert.deepEqual((await engine.endRun('job:discord', 'poll:discord', messages)).started, ['judge:discord']);
});

test('a page of messages with no text does not stop the next page from being read', async () => {
  const engine = await startedWithNoBacklog();
  const readUntil = new Date(STARTED_AT_MS + 60_000).toISOString();
  await engine.endRun('job:discord', 'poll:discord', { output: { items: [], readUntil } });
  const nextPoll = (await engine.wakeAfter(HALF_HOUR_MS)).start.find(({ key }) => key === 'poll:discord');
  assert.ok(nextPoll !== undefined && 'input' in nextPoll);
  assert.deepEqual(nextPoll.input, { since: readUntil, outputMaxBytes: Math.floor(JOB_OUTPUT_MAX_BYTES * 0.85) });
});

test('a first poll that fails does not lose the questions asked until the next one', async () => {
  const engine = startEngine();
  await engine.start();
  await engine.endRun('job:forum', 'poll:forum', { error: 'PostHog answered HTTP 503' });
  await engine.wakeAfter(HALF_HOUR_MS);
  const { community } = await engine.endRun('job:forum', 'poll:forum', { output: { items: [printedItem('early', 10)] } });
  assert.deepEqual(Object.keys(community.entries), ['forum:early']);
});

test('a busy Discord channel is read again at once, after the judge is done with the first page', async () => {
  const engine = await startedWithNoBacklog();
  await engine.endRun('job:discord', 'poll:discord', { output: { items: Array.from({ length: 60 }, (_, index) => printedItem(`m${index}`, 1 + index / 10, 'help')) } });
  await engine.wakeAfter(15_000);
  await engine.endRun('worker:judge', 'judge:discord', { output: { questions: [] } });
  assert.ok((await engine.wakeAfter(15_000)).started.includes('poll:discord'));
});

test('questions are researched one at a time, oldest first, and a run lost to a restart is started again', async () => {
  const { engine, answer } = await researching(9, 3);
  assert.deepEqual(answer.started, ['research:forum:q3#1']);
  assert.deepEqual((await engine.start(['research:forum:q3#1'])).started, ['poll:forum', 'poll:discord']);
  assert.ok((await engine.start()).started.includes('research:forum:q3#2'));
  const timedOut = await engine.endRun('worker:research', 'research:forum:q3#2', { error: 'ran out of time', isTimedOut: true });
  assert.deepEqual(timedOut.started, ['research:forum:q3#3'], 'one timeout is tried again');
  const failed = await engine.endRun('worker:research', 'research:forum:q3#3', { error: 'ran out of time', isTimedOut: true });
  assert.equal(failed.community.entries['forum:q3']?.status, 'error');
  assert.deepEqual(failed.started, ['research:forum:q9#1']);
});

test('research without the GitHub read token waits for the next start instead of failing the question', async () => {
  const { engine } = await researching(3, 9);
  const waiting = await engine.endRun('worker:research', 'research:forum:q3#1', { error: 'needs a GitHub read token', missingKeys: ['github.readToken'] });
  assert.equal(waiting.community.entries['forum:q3']?.status, 'queued');
  assert.deepEqual(waiting.community.researchWait, { key: 'github.readToken', reason: 'needs a GitHub read token' });
  assert.deepEqual(waiting.started, []);
  assert.ok((await engine.start()).started.includes('research:forum:q3#2'));
});

test('setting a question aside stops its run, and a late or unknown answer changes nothing', async () => {
  const { engine } = await researching(3);
  const aside = await engine.act('set-aside', 'forum:q3');
  assert.deepEqual(aside.stop, ['research:forum:q3#1']);
  const late = await engine.endRun('worker:research', 'research:forum:q3#1', { output: HIGH_REPORT });
  assert.equal(late.community.entries['forum:q3']?.status, 'aside');
  assert.equal(late.notify, undefined);
  assert.deepEqual((await engine.act('rerun', 'forum:q3')).started, ['research:forum:q3#2']);
  assert.match((await engine.act('rerun', 'forum:q3')).error ?? '', /still going/);
  assert.match((await engine.act('rerun', 'constructor')).error ?? '', /no longer tracked/);
});
