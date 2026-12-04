import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = path.join(import.meta.dirname, '..');

const BROWSER_FAKES = `
const noop = () => {};
const media = { matches: false, addEventListener: noop, removeEventListener: noop };
const fakeElement = () => ({ tagName: 'DIV', children: [], firstChild: null, dataset: {}, style: {}, classList: { add: noop, remove: noop, toggle: noop },
  append: noop, prepend: noop, remove: noop, appendChild: noop, insertBefore: noop, replaceChildren: noop, addEventListener: noop,
  setAttribute: noop, removeAttribute: noop, toggleAttribute: noop, getAttribute: () => null, contains: () => false, querySelector: () => null });
globalThis.window = { setInterval: () => 0, clearInterval: noop, setTimeout, clearTimeout, matchMedia: () => media, addEventListener: noop, removeEventListener: noop };
globalThis.document = { hidden: false, body: fakeElement(), addEventListener: noop, removeEventListener: noop,
  createElement: fakeElement, createElementNS: fakeElement, createTextNode: fakeElement, getElementById: () => fakeElement(), querySelector: () => fakeElement() };
`;

const BROWSER_RUN = `${BROWSER_FAKES}const { createRoot, createSignal, createRenderEffect, flush } = await import('solid-js');
const { defineAction } = await import('./public/state/define-action.ts');
const { defineCollection } = await import('./public/state/define-collection.ts');
const probeCollection = defineCollection({ name: 'packs', key: null, initial: { value: 'server' } });
const paintedLaterValues = [];
const paintedStoreValues = [];
let writeLaterValue = noop;
createRoot(() => {
  const [laterValue, setLaterValue] = createSignal('before');
  writeLaterValue = setLaterValue;
  createRenderEffect(() => laterValue(), (value) => { paintedLaterValues.push(value); });
  createRenderEffect(() => probeCollection.state.value, (value) => { paintedStoreValues.push(value); });
});
flush();
const answerReply = [];
const runProbeAction = defineAction({
  type: 'pack-approve',
  request: () => new Promise((resolve) => answerReply.push(resolve)),
  rollbackNotice: 'refused',
  optimistic: (_input, apply) => apply(probeCollection, (draft) => { draft.value = 'optimistic'; }),
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const outcome = runProbeAction({});
writeLaterValue('after');
await settle();
const laterPaintedBeforeReply = paintedLaterValues.at(-1);
const storePaintedBeforeReply = paintedStoreValues.at(-1);
answerReply[0]({ type: 'error', error: 'refused by the probe' });
const { ok } = await outcome;
await settle();
console.log(JSON.stringify({ laterPaintedBeforeReply, storePaintedBeforeReply, storePaintedAfterRefusal: paintedStoreValues.at(-1), ok }));
`;

test('a write made in the tick an action starts paints before the reply, and the optimistic value still shows and rolls back on a refusal', () => {
  const output = execFileSync(process.execPath, ['--conditions=browser', '--conditions=development', '--input-type=module', '--eval', BROWSER_RUN], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 });
  const painted = JSON.parse(output.trim().split('\n').at(-1) ?? '{}');
  assert.deepEqual(painted, { laterPaintedBeforeReply: 'after', storePaintedBeforeReply: 'optimistic', storePaintedAfterRefusal: 'server', ok: false });
});

const CANCEL_OUTCOME_RUN = `${BROWSER_FAKES}const { defineAction } = await import('./public/state/define-action.ts');
const { decideCancelReply } = await import('./public/board-session/dock-core.ts');
const { ANSWER_UNKNOWN_TEXT } = await import('./public/control-ws.ts');
const { REQUEST_TIMED_OUT_TEXT, UNREADABLE_SERVER_MESSAGE_TEXT } = await import('./public/updates-view-core.ts');
let repliesSeen = 0;
const cancelAnswering = (answer) => defineAction({ type: 'chat-cancel', timeoutMs: 300, request: answer, rollbackNotice: 'refused', onReply: () => { repliesSeen += 1; } });
const failureTextOf = async (answer) => decideCancelReply(await cancelAnswering(answer)({})).failureText;
const confirmedBehindStream = await cancelAnswering(() => Promise.resolve({ type: 'chat-cancel-result', appliedSeq: Number.MAX_SAFE_INTEGER }))({});
console.log(JSON.stringify({
  timedOut: await failureTextOf(() => Promise.reject(new Error(REQUEST_TIMED_OUT_TEXT))),
  dropped: await failureTextOf(() => Promise.reject(new Error(ANSWER_UNKNOWN_TEXT))),
  unreadable: await failureTextOf(() => Promise.reject(new Error(UNREADABLE_SERVER_MESSAGE_TEXT))),
  refused: await failureTextOf(() => Promise.resolve({ type: 'error', error: 'entry already sent' })),
  confirmedBehindStreamIsOk: confirmedBehindStream.ok,
  repliesSeenForConfirmed: repliesSeen,
}));
`;

test('a cancel with no answer or an unreadable answer says it may or may not have gone through, a refused cancel still says it could not, and a confirmed cancel stays confirmed when the state stream lags', () => {
  const output = execFileSync(process.execPath, ['--conditions=browser', '--conditions=development', '--input-type=module', '--eval', CANCEL_OUTCOME_RUN], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 });
  const failureTexts = JSON.parse(output.trim().split('\n').at(-1) ?? '{}');
  assert.match(failureTexts.timedOut, /^The server did not answer in time, so this may or may not have gone through/);
  assert.match(failureTexts.dropped, /^The connection dropped before the server answered, so this may or may not have gone through/);
  assert.match(failureTexts.unreadable, /may or may not have gone through/);
  assert.match(failureTexts.refused, /^Could not cancel the message: /);
  assert.equal(failureTexts.confirmedBehindStreamIsOk, true);
  assert.equal(failureTexts.repliesSeenForConfirmed, 1);
});
