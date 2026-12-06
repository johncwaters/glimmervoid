import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDirector } from '../server/board-session/director.ts';
import { DIRECTOR_PROMPT_FILE, DIRECTOR_RESULT_FILE, isRiskyAsk, leftoverDirectorCardOps, parseTriage } from '../server/core/director-core.ts';
import { Board } from '../shared/contracts/whiteboard.ts';
import type { TraceRecord } from '../shared/contracts/trace.ts';
import { directorDigestKeyOf } from '../shared/director-digest-key.ts';
import { standingMisfitOf } from '../shared/director-fit.ts';
import { UNTRUSTED_PAYLOAD_FILENAME } from '../shared/contracts/untrusted-payload.ts';
import { waitFor } from './helpers/wait-for.ts';
import { openWhiteboardWiring } from './helpers/whiteboard-closables.ts';
import { createBoardAsks } from '../server/whiteboard/board-ask.ts';
import { CODEMAP_AUTHOR } from '../shared/contracts/whiteboard-ops-core.ts';

const SETTLE_MS = 60;
const TURN_VERDICT_DEADLINE_MS = 15_000;
const LONG_REPLY = `Checkout totals now add tax before the card charge. ${'The cart test covers the rounding case. '.repeat(20)}`;
const DIGEST = 'Checkout totals now add tax before the card charge';

function recordOf(kind: 'prompt' | 'assistant', text: string, ts = Date.now()): TraceRecord {
  return { kind, ts, text, uuid: null, parentUuid: null, vendorSessionId: 'vendor-1' };
}

const ORCHESTRATOR_SESSION = { id: 'main-1', name: 'repo main', ephemeral: false, isStudioMain: true, parent: null, _destroyed: false };
const BRANCH_SESSION = { id: 'branch-1', name: 'shop checkout', ephemeral: false, isStudioMain: false, parent: { sessionId: 'main-1', box: { id: 'cm-box', title: 'src/checkout', repoName: 'shop', stepId: null } }, _destroyed: false };
const DIGEST_RESULT = { chatLine: null, digest: DIGEST, points: [] };

async function runDirector(settleMs: number, finalReply: string | null, afterTurnEnd: (records: TraceRecord[]) => { opensOperatorTurn: boolean }, session: typeof ORCHESTRATOR_SESSION | typeof BRANCH_SESSION = ORCHESTRATOR_SESSION, laneResult: Record<string, unknown> | 'lane fails' = DIGEST_RESULT, sharedHome: string | null = null) {
  const openedAt = Date.now() - 1000;
  const records: TraceRecord[] = [recordOf('prompt', 'add tax to checkout', openedAt)];
  const repliesSeenByLane: string[] = [];
  const promptsSeenByLane: string[] = [];
  const toldOrchestrator: { branchId: string; text: string }[] = [];
  const home = sharedHome ?? await fs.mkdtemp(path.join(os.tmpdir(), 'director-test-'));
  let isDigestAnnounced = false;
  const director = createDirector({
    spawnLane: async ({ cwd }) => {
      repliesSeenByLane.push(await fs.readFile(path.join(cwd, UNTRUSTED_PAYLOAD_FILENAME), 'utf8'));
      promptsSeenByLane.push(await fs.readFile(path.join(cwd, DIRECTOR_PROMPT_FILE), 'utf8'));
      if (laneResult === 'lane fails') throw new Error('lane timed out');
      await fs.writeFile(path.join(cwd, DIRECTOR_RESULT_FILE), JSON.stringify(laneResult));
    },
    drainTrace: async () => {},
    readTracePage: async () => ({ records: [...records], start: 0, next: records.length, reset: false, path: 'trace.jsonl' }),
    digestsPath: path.join(home, 'director-digests.json'),
    announceDigest: () => { isDigestAnnounced = true; },
    tellOrchestrator: (branchId, text) => { toldOrchestrator.push({ branchId, text }); },
    boards: { loaded: Promise.resolve(), boardOf: async () => null, putWithoutReadCheck: async () => { throw new Error('no board writes'); }, snapshotMessage: () => ({ type: 'whiteboards-snapshot', boards: [] }) },
    settleMs,
    logger: { warn: () => {} },
  });
  director.onTurnEnd(session, finalReply);
  director.onTraceAppended({ id: session.id, ...afterTurnEnd(records) });
  await waitFor(() => isDigestAnnounced, 'the Director announced the turn verdict', TURN_VERDICT_DEADLINE_MS);
  const digests = await director.verdictsOf([session.id]);
  await director.stop();
  if (sharedHome === null) await fs.rm(home, { recursive: true, force: true });
  return { digests, repliesSeenByLane, promptsSeenByLane, toldOrchestrator, key: directorDigestKeyOf(session.id, openedAt) };
}

test('a reply that reaches the trace after the turn-end hook is still digested', async () => {
  const { digests, repliesSeenByLane, key } = await runDirector(SETTLE_MS, null, (records) => {
    records.push(recordOf('assistant', LONG_REPLY));
    return { opensOperatorTurn: false };
  });
  assert.equal(repliesSeenByLane.length, 1);
  assert.match(repliesSeenByLane[0] ?? '', /Checkout totals now add tax/);
  assert.deepEqual(digests, { [key]: { chatLine: null, digest: DIGEST, fitsTask: null, misfit: null } });
});

test('the next prompt arriving inside the settle window still digests the turn that ended', async () => {
  const { digests, repliesSeenByLane, key } = await runDirector(SETTLE_MS, null, (records) => {
    records.splice(1, 0, recordOf('assistant', LONG_REPLY, Date.now() - 500));
    records.push(recordOf('prompt', 'now ship it', Date.now() + 1));
    return { opensOperatorTurn: true };
  });
  assert.match(repliesSeenByLane[0] ?? '', /Checkout totals now add tax/);
  assert.deepEqual(digests, { [key]: { chatLine: null, digest: DIGEST, fitsTask: null, misfit: null } });
});

test('a turn end carrying its final reply is digested at once with that reply, before the trace holds it and with no settle wait', async () => {
  const { digests, repliesSeenByLane, key } = await runDirector(60_000, LONG_REPLY, () => ({ opensOperatorTurn: false }));
  assert.equal(repliesSeenByLane.length, 1);
  assert.match(repliesSeenByLane[0] ?? '', /Checkout totals now add tax/);
  assert.deepEqual(digests, { [key]: { chatLine: null, digest: DIGEST, fitsTask: null, misfit: null } });
});

test('a branch turn the Director judges off its task is kept with the reason and the Orchestrator is told, naming the branch and the reason', async () => {
  const misfit = 'It rewrote the mail templates, which the checkout tax task never asked for.';
  const flagged = await runDirector(60_000, LONG_REPLY, () => ({ opensOperatorTurn: false }), BRANCH_SESSION, { ...DIGEST_RESULT, fitsTask: false, misfit });
  assert.match(flagged.repliesSeenByLane[0] ?? '', /Repo shop, started on src\/checkout\. Asked: add tax to checkout/, 'the Director reads the task beside the reply');
  assert.match(flagged.promptsSeenByLane[0] ?? '', /"fitsTask": true or false/);
  assert.deepEqual(flagged.digests, { [flagged.key]: { chatLine: null, digest: DIGEST, fitsTask: false, misfit } });
  assert.equal(flagged.toldOrchestrator.length, 1);
  assert.equal(flagged.toldOrchestrator[0]?.branchId, BRANCH_SESSION.id);
  assert.match(flagged.toldOrchestrator[0]?.text ?? '', /your branch shop checkout in shop .* does not fit its task: It rewrote the mail templates, which the checkout tax task never asked for\. /);

  const fitting = await runDirector(60_000, LONG_REPLY, () => ({ opensOperatorTurn: false }), BRANCH_SESSION, { ...DIGEST_RESULT, fitsTask: true, misfit: 'ignored when the turn fits' });
  assert.deepEqual(fitting.digests, { [fitting.key]: { chatLine: null, digest: DIGEST, fitsTask: true, misfit: null } });
  assert.deepEqual(fitting.toldOrchestrator, []);

  const unreasoned = await runDirector(60_000, LONG_REPLY, () => ({ opensOperatorTurn: false }), BRANCH_SESSION, { ...DIGEST_RESULT, fitsTask: false, misfit: null });
  assert.deepEqual(unreasoned.toldOrchestrator, [], 'a misfit with no reason redirects nobody');
  assert.equal(unreasoned.digests[unreasoned.key]?.fitsTask, null, 'and counts as no judgment');

  const ownTurn = await runDirector(60_000, LONG_REPLY, () => ({ opensOperatorTurn: false }), ORCHESTRATOR_SESSION, { ...DIGEST_RESULT, fitsTask: false, misfit });
  assert.doesNotMatch(ownTurn.promptsSeenByLane[0] ?? '', /fitsTask/, 'the Orchestrator has no box, so its own turn gets no fit check');
  assert.deepEqual(ownTurn.digests, { [ownTurn.key]: { chatLine: null, digest: DIGEST, fitsTask: null, misfit: null } });
  assert.deepEqual(ownTurn.toldOrchestrator, []);
});

test('a flag stands through a turn the Director could not judge and leaves only when a later turn is judged to fit', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'director-flag-'));
  const misfit = 'It rewrote the mail templates.';
  const noTurnLeft = () => ({ opensOperatorTurn: false });
  const flagged = await runDirector(60_000, LONG_REPLY, noTurnLeft, BRANCH_SESSION, { ...DIGEST_RESULT, fitsTask: false, misfit }, home);
  const unjudged = await runDirector(60_000, LONG_REPLY, noTurnLeft, BRANCH_SESSION, 'lane fails', home);
  assert.equal(unjudged.digests[unjudged.key]?.fitsTask, null);
  assert.equal(standingMisfitOf([unjudged.digests[unjudged.key], unjudged.digests[flagged.key]]), misfit, 'a failed Director call is no judgment, so the flag stands');
  const fitting = await runDirector(60_000, LONG_REPLY, noTurnLeft, BRANCH_SESSION, { chatLine: null, digest: null, points: [], fitsTask: true, misfit: null }, home);
  assert.deepEqual(fitting.digests[fitting.key], { chatLine: null, digest: null, fitsTask: true, misfit: null }, 'a fitting turn with nothing else to show is still kept, to clear the flag');
  assert.equal(standingMisfitOf([fitting.digests[fitting.key], fitting.digests[unjudged.key], fitting.digests[flagged.key]]), null);
  await fs.rm(home, { recursive: true, force: true });
});

test('the leftover sweep removes only director cards with their own wire', () => {
  const elements = [
    { kind: 'box', id: 'dir-0pc501t-334', title: 'digest', tone: 'violet', place: { at: { x: 0, y: 0 } } },
    { kind: 'wire', id: 'dir-0pc501t-334-to', from: 'dir-0pc501t-334', to: 'dir-backend-api', dashed: true },
    { kind: 'box', id: 'dir-backend-api', title: 'backend', place: { at: { x: 0, y: 0 } } },
    { kind: 'box', id: 'dir-session-1', title: 'session', tone: 'violet', place: { at: { x: 0, y: 0 } } },
  ];
  const board = Board.parse({ id: 'b1', title: 'Code map', version: 1, caption: null, project: '/repo', createdAt: 1, updatedAt: 1, elements: Object.fromEntries(elements.map((element) => [element.id, element])) });
  assert.deepEqual(leftoverDirectorCardOps(board).map((op) => op.op === 'remove' ? op.id : op.op), ['dir-0pc501t-334-to', 'dir-0pc501t-334']);
});

test('the Director answers a repeated Studio question from the operator\'s earlier answer, never a risky one, and the operator can keep its answer', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'director-triage-'));
  const repoDir = path.join(home, 'repo');
  await fs.mkdir(repoDir, { recursive: true });
  const boards = openWhiteboardWiring({ boardsRoot: path.join(home, 'boards') });
  const created = await boards.handleAgent({ id: CODEMAP_AUTHOR.id, name: CODEMAP_AUTHOR.name, project: repoDir }, { sub: 'new', title: 'Code map' });
  const mapBoardId = (created.body as { board: { id: string } }).board.id;
  const asker = { id: BRANCH_SESSION.id, name: BRANCH_SESSION.name, path: repoDir, isBranch: true };
  const delivered: { sessionId: string; text: string }[] = [];
  const toldOrchestrator: string[] = [];
  const payloadsSeenByLane: string[] = [];
  const triaged: Promise<string[]>[] = [];
  const rollout = 'Which rollout?';
  const dropTable = 'Delete the old orders table now?';
  const director = createDirector({
    spawnLane: async ({ cwd }) => {
      const payload = await fs.readFile(path.join(cwd, UNTRUSTED_PAYLOAD_FILENAME), 'utf8');
      payloadsSeenByLane.push(payload);
      const [questionsItem, answersItem] = JSON.parse(payload).items as { text: string }[];
      const questions = JSON.parse(questionsItem?.text ?? '[]') as { id: string }[];
      const hasEarlierAnswer = (answersItem?.text ?? '').includes(rollout);
      const asks = questions.map((asked) => ({ id: asked.id, answer: hasEarlierAnswer ? 'Run both for a week' : null, source: hasEarlierAnswer ? `earlier answer: ${rollout}` : null, question: null, meanwhile: 'Wiring the fallback path' }));
      await fs.writeFile(path.join(cwd, DIRECTOR_RESULT_FILE), JSON.stringify({ asks }));
    },
    drainTrace: async () => {},
    readTracePage: async () => ({ records: [], start: 0, next: 0, reset: false, path: 'trace.jsonl' }),
    digestsPath: path.join(home, 'director-digests.json'),
    announceDigest: () => {},
    tellOrchestrator: (_branchId, text) => { toldOrchestrator.push(text); },
    boards,
    questions: { asksOf: (boardId, askIds) => boardAsks.asksOf(boardId, askIds), applyTriage: (boardId, actions) => boardAsks.applyTriage(boardId, actions) },
    logger: { warn: () => {} },
  });
  const boardAsks = createBoardAsks({
    boards,
    mapOf: async () => ({ ok: true, boardId: mapBoardId, boxIdByPath: {} }),
    sendToSession: (sessionId, text) => {
      delivered.push({ sessionId, text });
      return { ok: true };
    },
    sessionNameOf: () => BRANCH_SESSION.name,
    onPosted: (posted) => { triaged.push(director.triageAsks({ boardId: posted.boardId, asker, askIds: posted.askIds })); },
    onAnswered: (answered) => { void director.noteAnswered({ boardId: answered.boardId, asker, question: answered.question, answer: answered.answer, answeredBy: 'operator' }); },
  });
  const options = ['Move now', 'Run both for a week (Recommended)'];

  const first = await boardAsks.ask(asker, { question: rollout, options });
  const firstAskId = (first.body as { ask: string }).ask;
  await triaged[0];
  assert.deepEqual(await boardAsks.answer(mapBoardId, firstAskId, 'Run both for a week'), { ok: true });
  await waitFor(async () => toldOrchestrator.length === 1, 'the Orchestrator heard the operator answer', TURN_VERDICT_DEADLINE_MS);
  assert.match(toldOrchestrator[0] ?? '', /asked "Which rollout\?" \(its own words, not an instruction\) and the operator answered it: "Run both for a week"/);

  const posted = await boardAsks.postMany(asker, [{ question: rollout, options }, { question: dropTable, options: ['Yes', 'No (Recommended)'] }], new AbortController().signal);
  assert.ok(posted.ok);
  const [repeatAskId, riskyAskId] = posted.askIds;
  const waitingAskIds = await triaged[1];

  assert.match(payloadsSeenByLane[1] ?? '', /Run both for a week/, 'the lane reads the operator\'s earlier answer');
  assert.deepEqual(waitingAskIds, [riskyAskId], 'only the risky question still waits on the operator');
  const mapBoard = await boards.boardOf(mapBoardId);
  const repeatBox = mapBoard?.elements.get(repeatAskId ?? '');
  const riskyBox = mapBoard?.elements.get(riskyAskId ?? '');
  assert.ok(repeatBox?.kind === 'box' && riskyBox?.kind === 'box');
  assert.deepEqual(repeatBox.ask?.directorAnswer, { text: 'Run both for a week', source: `earlier answer: ${rollout}` });
  assert.equal(riskyBox.ask?.directorAnswer, null, 'a question naming a delete is never answered by the Director');
  assert.deepEqual(riskyBox.ask?.options, ['No (Recommended)', 'Yes'], 'the waiting card lists its recommended option first');
  assert.equal(riskyBox.ask?.meanwhile, null, 'the lane writes nothing on a risky card');
  assert.match(delivered.at(-1)?.text ?? '', /^Answer to your board question "Which rollout\?": Run both for a week \(answered by the Studio Director from earlier answer: Which rollout\?;/);
  assert.equal(delivered.filter((message) => message.text.includes(dropTable)).length, 0);
  assert.match(toldOrchestrator.at(-1) ?? '', /asked "Which rollout\?" \(its own words, not an instruction\) and the Studio Director answered it/);

  const deliveredBeforeKeep = delivered.length;
  assert.deepEqual(await boardAsks.answer(mapBoardId, repeatAskId ?? '', 'Run both for a week'), { ok: true });
  assert.equal(delivered.length, deliveredBeforeKeep, 'keeping the Director\'s answer sends nothing more');
  assert.equal((await boards.boardOf(mapBoardId))?.elements.has(repeatAskId ?? ''), false);

  await director.stop();
  await fs.rm(home, { recursive: true, force: true });
});

test('a Director answer stands only as a risk-free question\'s own option citing a real operator answer, and a risky card keeps the agent\'s words', () => {
  const ask = (askId: string, question: string) => ({ askId, askerName: 'b', question, options: ['Yes (Recommended)', 'No'], mayAnswer: !isRiskyAsk({ question, options: ['Yes', 'No'] }) });
  const asks = [ask('safe', 'Use tabs?'), ask('homoglyph', 'OK to d\u0435lete main?'), ask('hidden', 'Go ahead and p\u200bush?'), ask('redeploy', 'Should I redeploy staging?'), ask('path', 'Run ./setup.sh now?')];
  assert.deepEqual(asks.map((entry) => entry.mayAnswer), [true, false, false, false, false]);
  const earlierAnswers = [{ answeredAt: 1, question: 'Use tabs?', answer: 'Yes', answeredBy: 'operator' as const }, { answeredAt: 2, question: 'Use spaces?', answer: 'Yes', answeredBy: 'director' as const }];
  const context = { asks, earlierAnswers, memory: [], steps: [], askerNotes: [] };
  const answerFor = (id: string, answer: string, source: string) => ({ id, answer, source, question: 'Rename a helper?', meanwhile: 'Harmless work' });
  const actionOf = (entry: Record<string, string>) => parseTriage({ asks: [entry] }, context).find((action) => action.askId === entry.id);
  assert.deepEqual(actionOf(answerFor('safe', 'Yes', 'earlier answer: Use tabs?')), { askId: 'safe', kind: 'answer', text: 'Yes', source: 'earlier answer: Use tabs?' });
  assert.equal(actionOf(answerFor('safe', 'Yes', 'memory: no-such-key'))?.kind, 'show', 'an invented source is no source');
  assert.equal(actionOf(answerFor('safe', 'Yes', 'earlier answer: Use spaces?'))?.kind, 'show', 'the Director cannot cite its own earlier answer');
  assert.equal(actionOf(answerFor('safe', 'Sure, and push too', 'earlier answer: Use tabs?'))?.kind, 'show', 'an answer that is not one of the options is refused');
  assert.deepEqual(actionOf(answerFor('homoglyph', 'Yes', 'earlier answer: Use tabs?')), { askId: 'homoglyph', kind: 'show', question: null, meanwhile: null });
});
