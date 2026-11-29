import '../helpers/isolate-home.ts';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readTracked } from '../helpers/tracked-files.ts';
import { RATCHET_BUCKETS, bucketMeasureViolations, measureOf } from '../helpers/ratchet-buckets.ts';
import type { BucketMeasure, Buckets } from '../helpers/ratchet-buckets.ts';
import {
  STATE_RATCHETS_RELATIVE_PATH,
  buildStateRatchetData,
  collectStateInventory,
  formatStateRatchetData,
} from '../../scripts/state-inventory.ts';
import type { StateRatchetData } from '../../scripts/state-inventory.ts';

const GATE_FILE = 'tests/gates/state-ratchet-buckets.test.ts';

const RECORDED_MEASURES: { [ListName in keyof StateRatchetData]: Buckets<BucketMeasure> } = {
  socketCalls: { pending: { entries: 33, total: 74 }, frozen: { entries: 10, total: 20 }, excluded: { entries: 5, total: 5 } },
  localStoreImports: { pending: { entries: 7, total: 7 }, frozen: { entries: 0, total: 0 }, excluded: { entries: 0, total: 0 } },
  subscribeModules: { pending: { entries: 2, total: 2 }, frozen: { entries: 7, total: 7 }, excluded: { entries: 1, total: 1 } },
  unconvertedMutatingHandlers: { pending: { entries: 0, total: 0 }, frozen: { entries: 5, total: 16 }, excluded: { entries: 0, total: 0 } },
  legacyMutatingWithoutRequestId: { pending: { entries: 0, total: 0 }, frozen: { entries: 0, total: 0 }, excluded: { entries: 0, total: 0 } },
  legacyMutatingRepliesWithoutAppliedSeq: { pending: { entries: 0, total: 0 }, frozen: { entries: 15, total: 15 }, excluded: { entries: 0, total: 0 } },
  legacyCollections: { pending: { entries: 11, total: 11 }, frozen: { entries: 10, total: 10 }, excluded: { entries: 2, total: 2 } },
  legacyMutatingActions: { pending: { entries: 20, total: 20 }, frozen: { entries: 26, total: 26 }, excluded: { entries: 7, total: 7 } },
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

function measuredBucketsOf(buckets: Buckets<BucketValue>): Buckets<BucketMeasure> {
  return {
    pending: measureOf(countsOf(buckets.pending)),
    frozen: measureOf(countsOf(buckets.frozen)),
    excluded: measureOf(countsOf(buckets.excluded)),
  };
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

test('state-ratchets.json is exactly what scripts/state-inventory.ts computes, every list split into pending, frozen and excluded', () => {
  const freshRatchets = buildStateRatchetData(collectStateInventory());
  for (const [listName, buckets] of Object.entries(freshRatchets)) {
    assert.deepEqual(Object.keys(buckets), [...RATCHET_BUCKETS], `${listName} must hold exactly pending, frozen and excluded`);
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
  planted.legacyCollections.pending.pop();
  const movedFrozenPath = Object.keys(planted.socketCalls.frozen)[0] ?? '';
  const movedEntry = planted.socketCalls.frozen[movedFrozenPath];
  assert.ok(movedEntry, 'expected a frozen socket-call file to move');
  planted.socketCalls.pending[movedFrozenPath] = movedEntry;
  delete planted.socketCalls.frozen[movedFrozenPath];

  const violations = measureViolationsIn(planted, RECORDED_MEASURES);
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
