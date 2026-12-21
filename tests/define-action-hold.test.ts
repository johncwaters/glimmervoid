import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = path.join(import.meta.dirname, '..');

const VIEW_STUBS = {
  'HeaderErrorNotice.tsx': 'export function mountHeaderErrorNotice(_stack, state) { globalThis.headerErrorNoticeState = state; }',
  'ActionStatusLine.tsx': 'export function paintActionStatusElement() {} export function createActionStatusElement() { return { element: {}, show() {}, clear() {} }; }',
};

const BROWSER_FAKES = `
const { registerHooks } = await import('node:module');
const viewStubs = ${JSON.stringify(VIEW_STUBS)};
registerHooks({ resolve: (specifier, context, nextResolve) => {
  const stubName = Object.keys(viewStubs).find((name) => specifier.endsWith('/' + name));
  if (!stubName) return nextResolve(specifier, context);
  return { url: 'data:text/javascript,' + encodeURIComponent(viewStubs[stubName]), shortCircuit: true };
} });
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

const TIMED_OUT_RUN = `${BROWSER_FAKES}const { defineAction } = await import('./public/state/define-action.ts');
const runTimedOutAction = defineAction({
  type: 'pack-approve',
  request: () => Promise.reject(new Error('Request timed out')),
  rollbackNotice: 'The session was not added.',
});
await runTimedOutAction({});
console.log(JSON.stringify(globalThis.headerErrorNoticeState.peek().message));
`;

test('an action the server did not answer in time says it may or may not have gone through, never that it failed', () => {
  const output = execFileSync(process.execPath, ['--conditions=browser', '--conditions=development', '--input-type=module', '--eval', TIMED_OUT_RUN], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 });
  const shownText = JSON.parse(output.trim().split('\n').at(-1) ?? '""');
  assert.match(shownText, /may or may not have gone through/);
});
