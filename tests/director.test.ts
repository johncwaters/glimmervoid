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

interface TriageLaneItems {
  questions: { id: string; question: string }[];
  answersText: string;
  open: { id: string; question: string }[];
}

async function openTriageRig(home: string, laneAsksOf: (items: TriageLaneItems) => Record<string, string | null>[], turnVerdictOf: (asked: { id: string }[]) => Record<string, unknown> = () => DIGEST_RESULT) {
  const repoDir = path.join(home, 'repo');
  await fs.mkdir(repoDir, { recursive: true });
  const boards = openWhiteboardWiring({ boardsRoot: path.join(home, 'boards') });
  const created = await boards.handleAgent({ id: CODEMAP_AUTHOR.id, name: CODEMAP_AUTHOR.name, project: repoDir }, { sub: 'new', title: 'Code map' });
  const mapBoardId = (created.body as { board: { id: string } }).board.id;
  const askerOf = (session: { id: string; name: string }) => ({ id: session.id, name: session.name, path: repoDir, isBranch: true });
  const askerById = new Map([BRANCH_SESSION, { id: 'branch-2', name: 'shop tax' }].map((session) => [session.id, askerOf(session)]));
  const delivered: { sessionId: string; text: string }[] = [];
  const toldOrchestrator: string[] = [];
  const payloadsSeenByLane: string[] = [];
  const triaged: Promise<string[]>[] = [];
  const refusedSessionIds = new Set<string>();
  const traceRecords: TraceRecord[] = [recordOf('prompt', 'add tax to checkout', Date.now() - 1000)];
  let announcedDigests = 0;
  const director = createDirector({
    spawnLane: async ({ cwd }) => {
      const payload = await fs.readFile(path.join(cwd, UNTRUSTED_PAYLOAD_FILENAME), 'utf8');
      payloadsSeenByLane.push(payload);
      const itemTextOf = (ref: string) => (JSON.parse(payload).items as { ref: string; text: string }[]).find((item) => item.ref === ref)?.text ?? '[]';
      if (JSON.parse(payload).source !== 'studio-questions') {
        await fs.writeFile(path.join(cwd, DIRECTOR_RESULT_FILE), JSON.stringify(turnVerdictOf(JSON.parse(itemTextOf('asked')))));
        return;
      }
      const asks = laneAsksOf({ questions: JSON.parse(itemTextOf('questions')), answersText: itemTextOf('answers'), open: JSON.parse(itemTextOf('open')) });
      await fs.writeFile(path.join(cwd, DIRECTOR_RESULT_FILE), JSON.stringify({ asks }));
    },
    drainTrace: async () => {},
    readTracePage: async () => ({ records: [...traceRecords], start: 0, next: traceRecords.length, reset: false, path: 'trace.jsonl' }),
    digestsPath: path.join(home, 'director-digests.json'),
    announceDigest: () => { announcedDigests += 1; },
    tellOrchestrator: (_branchId, text) => { toldOrchestrator.push(text); },
    boards,
    questions: { asksOf: (boardId, askIds) => boardAsks.asksOf(boardId, askIds), openAsksOf: (boardId) => boardAsks.openAsksOf(boardId), applyTriage: (boardId, actions) => boardAsks.applyTriage(boardId, actions), waitingQuestionsOf: async (sessionId) => { const asker = askerById.get(sessionId); return asker ? boardAsks.waitingQuestionsOf(asker) : null; }, withdrawAsker: (boardId, askId, sessionId) => boardAsks.withdrawAsker(boardId, askId, sessionId) },
    logger: { warn: () => {} },
  });
  const boardAsks = createBoardAsks({
    boards,
    mapOf: async () => ({ ok: true, boardId: mapBoardId, boxIdByPath: {} }),
    sendToSession: (sessionId, text) => {
      if (refusedSessionIds.has(sessionId)) return { ok: false, error: 'outbox full' };
      delivered.push({ sessionId, text });
      return { ok: true };
    },
    sessionNameOf: (sessionId) => askerById.get(sessionId)?.name ?? null,
    onPosted: (posted) => {
      const asker = askerById.get(posted.sessionId);
      if (asker) triaged.push(director.triageAsks({ boardId: posted.boardId, asker, askIds: posted.askIds }));
    },
    onAnswered: (answered) => {
      const asker = askerById.get(answered.sessionId);
      if (asker) void director.noteAnswered({ boardId: answered.boardId, asker, question: answered.question, answer: answered.answer, answeredBy: 'operator' });
    },
  });
  const endTurn = async (reply: string) => {
    const announcedBefore = announcedDigests;
    director.onTurnEnd(BRANCH_SESSION, reply);
    await waitFor(() => announcedDigests > announcedBefore, 'the Director judged the turn', TURN_VERDICT_DEADLINE_MS);
  };
  return { boards, boardAsks, director, mapBoardId, askerById, delivered, toldOrchestrator, payloadsSeenByLane, triaged, endTurn, refusedSessionIds };
}

test('the Director answers a repeated Studio question from the operator\'s earlier answer, never a risky one, and the operator can keep its answer', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'director-triage-'));
  const rollout = 'Which rollout?';
  const dropTable = 'Delete the old orders table now?';
  const { boards, boardAsks, director, mapBoardId, askerById, delivered, toldOrchestrator, payloadsSeenByLane, triaged } = await openTriageRig(home, ({ questions, answersText }) => {
    const hasEarlierAnswer = answersText.includes(rollout);
    return questions.map((asked) => ({ id: asked.id, answer: hasEarlierAnswer ? 'Run both for a week' : null, source: hasEarlierAnswer ? `earlier answer: ${rollout}` : null, sameAs: null, question: null, meanwhile: 'Wiring the fallback path' }));
  });
  const asker = askerById.get(BRANCH_SESSION.id) ?? assert.fail('the branch asker');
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
  const context = { asks, openAsks: [], earlierAnswers, memory: [], steps: [], askerNotes: [] };
  const answerFor = (id: string, answer: string, source: string) => ({ id, answer, source, question: 'Rename a helper?', meanwhile: 'Harmless work' });
  const actionOf = (entry: Record<string, string>) => parseTriage({ asks: [entry] }, context).find((action) => action.askId === entry.id);
  assert.deepEqual(actionOf(answerFor('safe', 'Yes', 'earlier answer: Use tabs?')), { askId: 'safe', kind: 'answer', text: 'Yes', source: 'earlier answer: Use tabs?' });
  assert.equal(actionOf(answerFor('safe', 'Yes', 'memory: no-such-key'))?.kind, 'show', 'an invented source is no source');
  assert.equal(actionOf(answerFor('safe', 'Yes', 'earlier answer: Use spaces?'))?.kind, 'show', 'the Director cannot cite its own earlier answer');
  assert.equal(actionOf(answerFor('safe', 'Sure, and push too', 'earlier answer: Use tabs?'))?.kind, 'show', 'an answer that is not one of the options is refused');
  assert.deepEqual(actionOf(answerFor('homoglyph', 'Yes', 'earlier answer: Use tabs?')), { askId: 'homoglyph', kind: 'show', question: null, meanwhile: null });
});

test('two branches asking the same question share one card naming both, and the operator\'s one answer reaches each in its own words', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'director-merge-'));
  const { boards, boardAsks, director, mapBoardId, askerById, delivered, toldOrchestrator, triaged, refusedSessionIds } = await openTriageRig(home, ({ questions, open }) => questions.map((asked) => ({
    id: asked.id, answer: null, source: null, sameAs: open.find((waiting) => waiting.question.startsWith(asked.question.slice(0, 10)))?.id ?? null, question: null, meanwhile: null,
  })));
  const checkout = askerById.get(BRANCH_SESSION.id) ?? assert.fail('the checkout branch');
  const tax = askerById.get('branch-2') ?? assert.fail('the tax branch');
  const options = ['Cents (Recommended)', 'Decimals'];

  const first = await boardAsks.ask(checkout, { question: 'Store money as cents?', options });
  const keptAskId = (first.body as { ask: string }).ask;
  await triaged[0];
  const second = await boardAsks.ask(tax, { question: 'Store money as cents or decimals?', options: ['Decimals', 'Cents'] });
  const mergedAskId = (second.body as { ask: string }).ask;
  assert.deepEqual(await triaged[1], [], 'a merged question leaves nothing new waiting');
  const riskyAsk = await boardAsks.ask(tax, { question: 'Store money as cents and drop the old column?', options });
  assert.deepEqual(await triaged[2], [(riskyAsk.body as { ask: string }).ask], 'a risky question never rides on another card');

  const board = await boards.boardOf(mapBoardId);
  assert.equal(board?.elements.has(mergedAskId), false);
  const [kept] = await boardAsks.openAsksOf(mapBoardId).then((open) => open.filter((shown) => shown.askBoxId === keptAskId));
  assert.deepEqual(kept?.ask.alsoAskedBy, [{ sessionId: tax.id, question: 'Store money as cents or decimals?' }]);
  assert.deepEqual(kept?.alsoAskedByNames, ['shop tax']);
  assert.deepEqual(kept?.askerSessionIds, [checkout.id, tax.id], 'the card shows in any Studio view holding one of its askers');

  const late = await boardAsks.ask(tax, { question: 'Round money half up?', options });
  const lateAskId = (late.body as { ask: string }).ask;
  await triaged[3];
  const [, answered] = await Promise.all([boardAsks.applyTriage(mapBoardId, [{ askId: lateAskId, kind: 'merge', intoAskId: keptAskId }]), boardAsks.answer(mapBoardId, keptAskId, 'Cents')]);
  assert.deepEqual(answered, { ok: true });
  assert.deepEqual(delivered.map((message) => [message.sessionId, message.text]), [
    [checkout.id, 'Answer to your board question "Store money as cents?": Cents'],
    [tax.id, 'Answer to your board question "Store money as cents or decimals?": Cents'],
    [tax.id, 'Answer to your board question "Round money half up?": Cents'],
  ], 'an answer racing a merge still reaches the merged asker');
  await waitFor(async () => toldOrchestrator.length === 3, 'the Orchestrator heard both branches answered', TURN_VERDICT_DEADLINE_MS);

  const cacheAskId = ((await boardAsks.ask(checkout, { question: 'Pick a cache?', options })).body as { ask: string }).ask;
  await triaged[4];
  await boardAsks.ask(tax, { question: 'Pick a cache layer?', options });
  await triaged[5];
  await boardAsks.ask(checkout, { question: 'Pick a cache?', options });
  await triaged[6];
  refusedSessionIds.add(tax.id);
  const deliveredBefore = delivered.length;
  const partly = await boardAsks.answer(mapBoardId, cacheAskId, 'Cents');
  assert.equal(partly.ok, false, 'an answer that missed an asker says so');
  assert.deepEqual(delivered.slice(deliveredBefore).map((message) => message.sessionId), [checkout.id], 'an agent asking again on its own card hears the answer once');
  const missedCard = (await boards.boardOf(mapBoardId))?.elements.get(cacheAskId);
  assert.ok(missedCard?.kind === 'box');
  assert.deepEqual([missedCard.ask?.sessionId, missedCard.ask?.alsoAskedBy], [tax.id, []], 'the card stays for the asker the answer missed');
  await director.stop();
  await fs.rm(home, { recursive: true, force: true });
});

test('a branch whose turn settles its own map question leaves that card, and a card it shares stays for the other asker in its words', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'director-settled-'));
  const { boards, boardAsks, director, mapBoardId, askerById, toldOrchestrator, payloadsSeenByLane, triaged, endTurn } = await openTriageRig(
    home,
    ({ questions, open }) => questions.map((asked) => ({ id: asked.id, answer: null, source: null, sameAs: open.find((waiting) => waiting.question.startsWith(asked.question.slice(0, 10)))?.id ?? null, question: null, meanwhile: null })),
    (asked) => ({ ...DIGEST_RESULT, settled: [...asked.map((question) => question.id), 'ask-not-theirs'] }),
  );
  const checkout = askerById.get(BRANCH_SESSION.id) ?? assert.fail('the checkout branch');
  const tax = askerById.get('branch-2') ?? assert.fail('the tax branch');
  const options = ['Cents', 'Decimals'];
  const ownAskId = ((await boardAsks.ask(checkout, { question: 'Name the helper roundCents?', options: ['Yes', 'No'] })).body as { ask: string }).ask;
  await triaged[0];
  const sharedAskId = ((await boardAsks.ask(checkout, { question: 'Store money as cents?', options })).body as { ask: string }).ask;
  await triaged[1];
  await boardAsks.ask(tax, { question: 'Store money as cents or decimals?', options });
  await triaged[2];

  const directorAnsweredAskId = ((await boardAsks.ask(checkout, { question: 'Use tabs?', options: ['Yes', 'No'] })).body as { ask: string }).ask;
  await triaged[3];
  await boardAsks.applyTriage(mapBoardId, [{ askId: directorAnsweredAskId, kind: 'answer', text: 'Yes', source: 'memory: tabs' }]);

  await endTurn('I went with cents and named the helper roundCents.');

  assert.match(payloadsSeenByLane.at(-1) ?? '', /Name the helper roundCents\?/, 'the turn lane reads the questions this branch still waits on');
  const board = await boards.boardOf(mapBoardId);
  assert.equal(board?.elements.has(ownAskId), false, 'a card only this branch asked leaves the map');
  assert.equal(board?.elements.has(directorAnsweredAskId), true, 'a Director-answered card waits for the operator\'s Keep or Change');
  assert.doesNotMatch(payloadsSeenByLane.at(-1) ?? '', /Use tabs\?/);
  const shared = board?.elements.get(sharedAskId);
  assert.ok(shared?.kind === 'box');
  assert.deepEqual([shared.ask?.sessionId, shared.ask?.askedQuestion, shared.ask?.alsoAskedBy], [tax.id, 'Store money as cents or decimals?', []], 'a shared card stays, now asked only by the other branch');
  assert.equal(toldOrchestrator.filter((text) => text.includes('settled its own map question')).length, 2);
  await director.stop();
  await fs.rm(home, { recursive: true, force: true });
});
