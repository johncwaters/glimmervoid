import '../helpers/isolate-home.ts';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readTracked } from '../helpers/tracked-files.ts';
import { ACTION_RATCHET_BUCKETS, FROZEN_STORE_REASONS, LOCAL_STORE_IMPORT_REASONS, RATCHET_BUCKETS, SOCKET_RATCHET_BUCKETS, UNREAD_SOCKET_REASONS, bucketMeasureViolations, measureOf } from '../helpers/ratchet-buckets.ts';
import { frozenFeatureOfPath, readFrozenPathPrefixesByFeature } from '../helpers/frozen-paths.ts';
import type { ActionBuckets, BucketMeasure, Buckets } from '../helpers/ratchet-buckets.ts';
import {
  STATE_RATCHETS_RELATIVE_PATH,
  buildStateRatchetData,
  collectStateInventory,
  collectStateInventoryFromFiles,
  findSocketCallsInSource,
  formatStateRatchetData,
  readStateInventorySources,
} from '../../scripts/state-inventory.ts';
import type { StateRatchetData } from '../../scripts/state-inventory.ts';

const GATE_FILE = 'tests/gates/state-ratchet-buckets.test.ts';

const RECORDED_MEASURES: { [ListName in keyof StateRatchetData]: Buckets<BucketMeasure> & { unsent?: BucketMeasure; unread?: BucketMeasure } } = {
  socketCalls: { pending: { entries: 0, total: 0 }, frozen: { entries: 15, total: 29 }, excluded: { entries: 22, total: 40 }, unread: { entries: 6, total: 6 } },
  localStoreImports: { pending: { entries: 0, total: 0 }, frozen: { entries: 0, total: 0 }, excluded: { entries: 7, total: 7 } },
  subscribeModules: { pending: { entries: 0, total: 0 }, frozen: { entries: 9, total: 9 }, excluded: { entries: 1, total: 1 } },
  unconvertedMutatingHandlers: { pending: { entries: 0, total: 0 }, frozen: { entries: 5, total: 16 }, excluded: { entries: 0, total: 0 } },
  legacyMutatingWithoutRequestId: { pending: { entries: 0, total: 0 }, frozen: { entries: 0, total: 0 }, excluded: { entries: 0, total: 0 } },
  legacyMutatingRepliesWithoutAppliedSeq: { pending: { entries: 0, total: 0 }, frozen: { entries: 15, total: 15 }, excluded: { entries: 0, total: 0 } },
  legacyCollections: { pending: { entries: 0, total: 0 }, frozen: { entries: 10, total: 10 }, excluded: { entries: 2, total: 2 } },
  legacyMutatingActions: { pending: { entries: 0, total: 0 }, frozen: { entries: 26, total: 26 }, excluded: { entries: 7, total: 7 }, unsent: { entries: 1, total: 1 } },
};

type BucketValue = readonly string[] | Readonly<Record<string, number | Readonly<Record<string, number>>>>;

function totalOf(count: number | Readonly<Record<string, number>>): number {
  if (typeof count === 'number') return count;
  return Object.values(count).reduce((sum, part) => sum + part, 0);
}

function countsOf(value: BucketValue): readonly string[] | Readonly<Record<string, number>> {
  if (Array.isArray(value)) return value as readonly string[];
  const countsByKey: Record<string, number> = {};
  for (const [key, count] of Object.entries(value as Readonly<Record<string, number | Readonly<Record<string, number>>>>)) countsByKey[key] = totalOf(count);
  return countsByKey;
}

function measuredBucketsOf(buckets: Buckets<BucketValue> & { unsent?: BucketValue; unread?: BucketValue }): Buckets<BucketMeasure> & { unsent?: BucketMeasure; unread?: BucketMeasure } {
  const measured = {
    ...(buckets.unsent === undefined ? {} : { unsent: measureOf(countsOf(buckets.unsent)) }),
    ...(buckets.unread === undefined ? {} : { unread: measureOf(countsOf(buckets.unread)) }),
    pending: measureOf(countsOf(buckets.pending)),
    frozen: measureOf(countsOf(buckets.frozen)),
    excluded: measureOf(countsOf(buckets.excluded)),
  };
  return measured;
}

function measureViolationsIn(ratchets: StateRatchetData, recorded: typeof RECORDED_MEASURES): string[] {
  return (Object.keys(recorded) as (keyof StateRatchetData)[]).flatMap((listName) =>
    bucketMeasureViolations(listName, measuredBucketsOf(ratchets[listName] as Buckets<BucketValue>), recorded[listName], `${GATE_FILE} RECORDED_MEASURES`),
  );
}

type PendingBaseline = readonly string[] | Readonly<Record<string, number | Readonly<Record<string, number>>>>;

function gitOutput(gitArguments: readonly string[]): string | null {
  try {
    return execFileSync('git', gitArguments, { cwd: path.join(import.meta.dirname, '../..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

function mainlineRatchetsText(): { baseRef: string; text: string } | null {
  for (const mainlineRef of ['origin/main', 'main']) {
    const mergeBase = gitOutput(['merge-base', 'HEAD', mainlineRef])?.trim();
    if (!mergeBase) continue;
    const text = gitOutput(['show', `${mergeBase}:${STATE_RATCHETS_RELATIVE_PATH}`]);
    if (text !== null) return { baseRef: `${mainlineRef} (${mergeBase.slice(0, 9)})`, text };
  }
  return null;
}

function pendingBaselineOf(baseList: unknown): PendingBaseline {
  if (typeof baseList === 'object' && baseList !== null && !Array.isArray(baseList) && 'pending' in baseList) {
    return (baseList as { pending: PendingBaseline }).pending;
  }
  return baseList as PendingBaseline;
}

function pendingEntriesNotInBaseline(listName: string, pending: BucketValue, baseline: PendingBaseline, baseRef: string): string[] {
  if (Array.isArray(pending)) {
    const baselineEntries = new Set(baseline as readonly string[]);
    return (pending as readonly string[])
      .filter((entry) => !baselineEntries.has(entry))
      .map((entry) => `${listName}.pending gained "${entry}", not pending at ${baseRef}: pending only shrinks, so write it the state or Solid way`);
  }
  const baselineCounts = countsOf(baseline as BucketValue) as Readonly<Record<string, number>>;
  return Object.entries(countsOf(pending) as Readonly<Record<string, number>>)
    .filter(([key, count]) => !Object.hasOwn(baselineCounts, key) || count > (baselineCounts[key] ?? 0))
    .map(([key, count]) => `${listName}.pending has ${key} at ${count}, ${baselineCounts[key] ?? 0} at ${baseRef}: pending only shrinks, so write it the state or Solid way`);
}

function pendingGrowthViolationsIn(ratchets: StateRatchetData, baseRatchets: Readonly<Record<string, unknown>>, baseRef: string): string[] {
  return (Object.keys(ratchets) as (keyof StateRatchetData)[]).flatMap((listName) =>
    pendingEntriesNotInBaseline(listName, ratchets[listName].pending as BucketValue, pendingBaselineOf(baseRatchets[listName] ?? []), baseRef),
  );
}

function unreadSendLinesIn(source: string): string[] {
  const { sendControlMsg, sendControlRequest } = findSocketCallsInSource(source);
  const sourceLines = source.split('\n');
  return [...sendControlMsg, ...sendControlRequest].filter((call) => call.messageType === null).map((call) => sourceLines[call.line - 1] ?? '');
}

const EXTRA_BUCKETS_BY_LIST: Readonly<Record<string, readonly string[]>> = { legacyMutatingActions: ACTION_RATCHET_BUCKETS, socketCalls: SOCKET_RATCHET_BUCKETS };

test('state-ratchets.json is exactly what scripts/state-inventory.ts computes, every list split into pending, frozen and excluded', () => {
  const freshRatchets = buildStateRatchetData(collectStateInventory());
  for (const [listName, buckets] of Object.entries(freshRatchets)) {
    const expectedBuckets = EXTRA_BUCKETS_BY_LIST[listName] ?? RATCHET_BUCKETS;
    assert.deepEqual(Object.keys(buckets), [...expectedBuckets], `${listName} must hold exactly ${expectedBuckets.join(', ')}`);
  }
  assert.equal(
    readTracked(STATE_RATCHETS_RELATIVE_PATH),
    formatStateRatchetData(freshRatchets),
    `${STATE_RATCHETS_RELATIVE_PATH} differs from a fresh computation: run node scripts/state-inventory.ts --write-ratchets, never edit it by hand`,
  );
});

test('pending only shrinks and frozen and excluded stay exact against the recorded measures', () => {
  const violations = measureViolationsIn(buildStateRatchetData(collectStateInventory()), RECORDED_MEASURES);
  assert.deepEqual(violations, [], `State ratchet bucket violations:\n  ${violations.join('\n  ')}`);
});

test('every reasoned exclusion names a file the inventory still holds, each unread socket file has a reason, and each frozen store is imported by the frozen file its reason names', () => {
  const ratchets = buildStateRatchetData(collectStateInventory());
  assert.deepEqual(Object.keys(ratchets.localStoreImports.excluded).sort(), Object.keys(LOCAL_STORE_IMPORT_REASONS).sort());
  assert.deepEqual(Object.keys(ratchets.socketCalls.unread).sort(), Object.keys(UNREAD_SOCKET_REASONS).sort());
  assert.deepEqual(unreadSendLinesIn(readTracked('public/app.ts')), ['setUsageRequestSender(sendControlMsg);']);
  for (const [storePath, reason] of Object.entries(FROZEN_STORE_REASONS)) {
    assert.ok(ratchets.subscribeModules.frozen.includes(storePath), `${storePath} no longer exports subscribe*: remove its reason`);
    const subscriberPath = /public\/\S+\.ts/.exec(reason)?.[0] ?? '';
    assert.notEqual(frozenFeatureOfPath(subscriberPath, readFrozenPathPrefixesByFeature()), null, `${subscriberPath} is not frozen`);
    assert.ok(readTracked(subscriberPath).includes(`/${path.posix.basename(storePath)}'`), `${subscriberPath} no longer imports ${storePath}`);
  }
});

test('no pending entry joins or grows against the mainline merge base, so a swap inside a bucket fails too', (testContext) => {
  const mainline = mainlineRatchetsText();
  if (mainline === null) {
    testContext.skip('no main or origin/main merge base in this clone; RECORDED_MEASURES still bounds every bucket');
    return;
  }
  const violations = pendingGrowthViolationsIn(buildStateRatchetData(collectStateInventory()), JSON.parse(mainline.text), mainline.baseRef);
  assert.deepEqual(violations, [], `State ratchet pending growth:\n  ${violations.join('\n  ')}`);
});

test('state-ratchet-buckets gate fails on planted pending growth, a pending drop left unrecorded, and a moved frozen entry', () => {
  const planted = structuredClone(buildStateRatchetData(collectStateInventory()));
  planted.legacyMutatingActions.pending.push('planted-new-action');
  const recorded = structuredClone(RECORDED_MEASURES);
  recorded.legacyCollections.pending = { entries: planted.legacyCollections.pending.length + 1, total: planted.legacyCollections.pending.length + 1 };
  const movedFrozenPath = Object.keys(planted.socketCalls.frozen)[0] ?? '';
  const movedEntry = planted.socketCalls.frozen[movedFrozenPath];
  assert.ok(movedEntry, 'expected a frozen socket-call file to move');
  planted.socketCalls.pending[movedFrozenPath] = movedEntry;
  delete planted.socketCalls.frozen[movedFrozenPath];

  const violations = measureViolationsIn(planted, recorded);
  assert.ok(violations.some((entry) => entry.startsWith('legacyMutatingActions.pending grew') && entry.includes('only shrinks')), violations.join(' | '));
  assert.ok(violations.some((entry) => entry.startsWith('legacyCollections.pending is now') && entry.includes('lower its recorded measure')), violations.join(' | '));
  assert.ok(violations.some((entry) => entry.startsWith('socketCalls.pending grew')), violations.join(' | '));
  assert.ok(violations.some((entry) => entry.startsWith('socketCalls.frozen is') && entry.includes('frozen-paths.json')), violations.join(' | '));

  const baseline = structuredClone(buildStateRatchetData(collectStateInventory()));
  const swapped = structuredClone(baseline);
  swapped.localStoreImports.pending = { 'public/planted-new-debt.ts': 1 };
  baseline.localStoreImports.pending = { 'public/planted-old-debt.ts': 1 };
  const flatBaseline = { ...baseline, legacyCollections: ['planted-old-collection'] };
  swapped.legacyCollections.pending = ['planted-new-collection'];
  const swapViolations = pendingGrowthViolationsIn(swapped, flatBaseline, 'main');
  assert.ok(swapViolations.some((entry) => entry.startsWith('localStoreImports.pending has public/planted-new-debt.ts at 1, 0 at main')), swapViolations.join(' | '));
  assert.ok(swapViolations.some((entry) => entry.startsWith('legacyCollections.pending gained "planted-new-collection"')), swapViolations.join(' | '));
  assert.equal(swapViolations.length, 2, swapViolations.join(' | '));
});

function legacyActionsWithPlantedFile(plantedPath: string, plantedSource: string): ActionBuckets<string[]> {
  const { sourceFiles, handlerFiles, sharedFiles } = readStateInventorySources();
  const plantedFile = { path: plantedPath, content: plantedSource };
  const isShared = plantedPath.startsWith('shared/');
  const inventory = collectStateInventoryFromFiles(isShared ? sourceFiles : [...sourceFiles, plantedFile], handlerFiles, isShared ? [...sharedFiles, plantedFile] : sharedFiles);
  return buildStateRatchetData(inventory).legacyMutatingActions;
}

const PLANTED_KILL_SENDERS: readonly { name: string; path: string; source: string }[] = [
  { name: 'a quoted literal', path: 'public/planted-sender.ts', source: "sendControlMsg({ type: 'kill', id: sessionId });\n" },
  { name: 'a constant in shared/', path: 'shared/planted-types.ts', source: "export const SESSION_STOP_TYPE = 'kill';\n" },
  { name: 'an object key', path: 'public/planted-sender.ts', source: "const senders = { kill: stopSession };\nsendControlMsg({ type: Object.keys(senders)[0], id: sessionId });\n" },
  { name: 'a template head', path: 'public/planted-sender.ts', source: "const rest = 'll';\nsendControlMsg({ type: `ki${rest}`, id: sessionId });\n" },
  { name: 'a template tail', path: 'public/planted-sender.ts', source: "const head = 'ki';\nsendControlMsg({ type: `${head}ll`, id: sessionId });\n" },
  { name: 'a literal inside a template placeholder', path: 'public/planted-sender.ts', source: "sendControlMsg({ type: `${'kill'}`, id: sessionId });\n" },
  { name: 'a concatenation', path: 'public/planted-sender.ts', source: "sendControlMsg({ type: 'ki' + suffix, id: sessionId });\n" },
  { name: 'a joined array', path: 'public/planted-sender.ts', source: "sendControlMsg({ type: ['ki', 'll'].join(''), id: sessionId });\n" },
  { name: 'an upper case literal', path: 'public/planted-sender.ts', source: "sendControlMsg({ type: 'KILL'.toLowerCase(), id: sessionId });\n" },
];

test('a mutating type nothing on the dashboard path names is unsent, and any planted sender, however it builds the type, moves it back to pending', () => {
  const committed = buildStateRatchetData(collectStateInventory());
  assert.deepEqual(committed.legacyMutatingActions.unsent, ['kill'], 'kill is the one mutating type no file under public/ or shared/ names');
  for (const sender of PLANTED_KILL_SENDERS) {
    const planted = legacyActionsWithPlantedFile(sender.path, sender.source);
    assert.ok(planted.pending.includes('kill') && !planted.unsent.includes('kill'), `${sender.name} must move kill back to pending`);
    const violations = measureViolationsIn({ ...committed, legacyMutatingActions: planted }, RECORDED_MEASURES);
    assert.ok(violations.some((entry) => entry.startsWith('legacyMutatingActions.pending grew')), `${sender.name}: ${violations.join(' | ')}`);
  }
});

const PLANTED_DISMISS_SENDS: readonly { source: string; bucket: 'pending' | 'excluded' | 'unread' }[] = [
  { source: "sendControlMsg({ type: 'dismiss', id });\n", bucket: 'pending' },
  { source: "void sendControlRequest('dismiss', { id });\n", bucket: 'pending' },
  { source: "sendControlMsg({ type: 'alert-seen', id });\n", bucket: 'excluded' },
  { source: "sendControlMsg({ type: 'alert-seen', ...message });\n", bucket: 'unread' },
  { source: "sendControlMsg({ type: 'alert-seen', type: 'dismiss' });\n", bucket: 'unread' },
  { source: "sendControlMsg({ id, type: 'dismiss' });\n", bucket: 'unread' },
  { source: "sendControlMsg({ type: 'alert-seen', text: '}', ...message });\n", bucket: 'unread' },
  { source: "sendControlMsg({ type: 'whiteboard-delete', id });\n", bucket: 'pending' },
  { source: "void sendControlRequest(type, { id });\n", bucket: 'unread' },
  { source: "const send = sendControlMsg;\n", bucket: 'unread' },
  { source: "confirmThen({ send: () => sendControlMsg({ type: 'dismiss' }) });\n", bucket: 'pending' },
];

test('a planted direct send is pending when its literal type is mutating, in the terminal files too, and unread when its type cannot be read', () => {
  const { sourceFiles, handlerFiles, sharedFiles } = readStateInventorySources();
  for (const { source, bucket } of PLANTED_DISMISS_SENDS) {
    const plantedPath = 'public/session-card/terminal-planted.ts';
    const planted = buildStateRatchetData(collectStateInventoryFromFiles([...sourceFiles, { path: plantedPath, content: source }], handlerFiles, sharedFiles));
    const foundIn = SOCKET_RATCHET_BUCKETS.filter((bucketName) => Object.hasOwn(planted.socketCalls[bucketName], plantedPath));
    assert.deepEqual(foundIn, [bucket], source);
    const violations = measureViolationsIn(planted, RECORDED_MEASURES);
    assert.ok(violations.some((entry) => entry.startsWith(`socketCalls.${bucket}`)), `${source}: ${violations.join(' | ')}`);
  }
});

const PLANTED_ALIAS_SENDS: readonly string[] = [
  "const request = sendControlRequest;\nvoid request('dismiss', { id });\n",
  "let send;\nsend = sendControlMsg;\nsend({ type: 'dismiss', id });\n",
  "const { sendControlRequest: request } = await import('../control-ws.ts');\nvoid request('dismiss', { id });\n",
  "const relay = sendControlMsg;\nconst send = relay;\nsend({ type: 'dismiss', id });\n",
  "const request: typeof sendControlRequest = sendControlRequest;\nvoid request('dismiss', { id });\n",
  "const request: (type: string, payload: unknown) => Promise<unknown> = sendControlRequest;\nvoid request('dismiss', { id });\n",
  "const request = (sendControlRequest);\nvoid request('dismiss', { id });\n",
  "const request = sendControlRequest ?? fallbackSender;\nvoid request('dismiss', { id });\n",
  "const $send = sendControlMsg;\n$send({ type: 'dismiss', id });\n",
];

test('a send through a local name for the sender is pending when its literal type is mutating', () => {
  const { sourceFiles, handlerFiles, sharedFiles } = readStateInventorySources();
  for (const source of PLANTED_ALIAS_SENDS) {
    const plantedPath = 'public/session-card/alias-planted.ts';
    const planted = buildStateRatchetData(collectStateInventoryFromFiles([...sourceFiles, { path: plantedPath, content: source }], handlerFiles, sharedFiles));
    assert.ok(Object.hasOwn(planted.socketCalls.pending, plantedPath), source);
  }
});
