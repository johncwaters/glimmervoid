import '../helpers/isolate-home.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readTracked, trackedFiles } from '../helpers/tracked-files.ts';

const REPO_ROOT = path.join(import.meta.dirname, '../..');
const FROZEN_PATHS_FILE = 'tests/gates/frozen-paths.json';
const FREEZE_DIGESTS_FILE = 'tests/gates/frozen-digests.json';
const FROZEN_CHANGES_FILE = 'tests/gates/frozen-changes.json';
const ALLOWED_CHANGE_CLASSES = ['crash', 'data-loss', 'security'];
const ALLOWED_CLASSES_PHRASE = `${ALLOWED_CHANGE_CLASSES.slice(0, -1).join(', ')} or ${ALLOWED_CHANGE_CLASSES.at(-1)}`;
const DIGEST_PATTERN = /^[0-9a-f]{16}$/;
const NUL_BYTE = 0;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;

type FrozenPathPrefixesByFeature = Readonly<Record<string, readonly string[]>>;
type DigestByFeature = Readonly<Record<string, string>>;

interface FrozenChangeRecord {
  feature: string;
  digest: string;
  class: string;
  summary: string;
}

interface FrozenFile {
  path: string;
  bytes: Buffer;
}

function frozenFeatureOfPath(repoPath: string, prefixesByFeature: FrozenPathPrefixesByFeature): string | null {
  for (const [feature, pathPrefixes] of Object.entries(prefixesByFeature)) {
    if (pathPrefixes.some((pathPrefix) => repoPath.startsWith(pathPrefix))) return feature;
  }
  return null;
}

function bytesWithLfLineEndings(fileBytes: Buffer): Uint8Array {
  if (fileBytes.includes(NUL_BYTE)) return fileBytes;
  return fileBytes.filter((byte, byteIndex) => byte !== CARRIAGE_RETURN || fileBytes[byteIndex + 1] !== LINE_FEED);
}

function digestOfFrozenFiles(frozenFiles: readonly FrozenFile[]): string {
  const featureDigest = createHash('sha256');
  const filesInPathOrder = [...frozenFiles].sort((first, second) => (first.path < second.path ? -1 : 1));
  for (const frozenFile of filesInPathOrder) {
    featureDigest.update(`${frozenFile.path}\n`);
    featureDigest.update(bytesWithLfLineEndings(frozenFile.bytes));
  }
  return featureDigest.digest('hex').slice(0, 16);
}

function currentDigestByFeatureOf(trackedPaths: readonly string[], prefixesByFeature: FrozenPathPrefixesByFeature): DigestByFeature {
  const frozenFilesByFeature = new Map<string, FrozenFile[]>(Object.keys(prefixesByFeature).map((feature) => [feature, []]));
  for (const repoPath of trackedPaths) {
    const feature = frozenFeatureOfPath(repoPath, prefixesByFeature);
    if (feature === null) continue;
    frozenFilesByFeature.get(feature)?.push({ path: repoPath, bytes: fs.readFileSync(path.join(REPO_ROOT, repoPath)) });
  }
  return Object.fromEntries([...frozenFilesByFeature].map(([feature, frozenFiles]) => [feature, digestOfFrozenFiles(frozenFiles)]));
}

function changeRecordProblemsIn(changeRecords: readonly Partial<FrozenChangeRecord>[], frozenFeatures: readonly string[]): string[] {
  const problems: string[] = [];
  changeRecords.forEach((changeRecord, recordIndex) => {
    const recordLabel = `${FROZEN_CHANGES_FILE} record ${recordIndex + 1}`;
    const { feature = '', digest = '', class: changeClass = '', summary = '' } = changeRecord;
    if (!frozenFeatures.includes(feature)) problems.push(`${recordLabel}: "${feature}" is not a frozen feature (${frozenFeatures.join(', ')})`);
    if (!DIGEST_PATTERN.test(digest)) problems.push(`${recordLabel}: digest "${digest}" is not the 16 hex characters this gate prints`);
    if (!ALLOWED_CHANGE_CLASSES.includes(changeClass)) {
      problems.push(`${recordLabel}: class "${changeClass}" is not accepted; a frozen feature takes only a ${ALLOWED_CLASSES_PHRASE} fix`);
    }
    if (summary.trim() === '') problems.push(`${recordLabel}: summary must say what broke and what the fix does`);
  });
  return problems;
}

function frozenChangeViolationsIn(frozenState: {
  currentDigestByFeature: DigestByFeature;
  freezeDigestByFeature: DigestByFeature;
  changeRecords: readonly Partial<FrozenChangeRecord>[];
}): string[] {
  const violations: string[] = [];
  for (const [feature, currentDigest] of Object.entries(frozenState.currentDigestByFeature)) {
    const freezeDigest = frozenState.freezeDigestByFeature[feature];
    if (freezeDigest === undefined) continue;
    const latestChangeRecord = frozenState.changeRecords.findLast((changeRecord) => changeRecord.feature === feature);
    const acceptedDigest = latestChangeRecord?.digest ?? freezeDigest;
    if (currentDigest === acceptedDigest) continue;
    violations.push(
      `${feature}: frozen files changed, digest is now ${currentDigest}. A frozen feature takes only a ${ALLOWED_CLASSES_PHRASE} fix: ` +
        `append {"feature":"${feature}","digest":"${currentDigest}","class":"<one of those three>","summary":"<what broke and what the fix does>"} ` +
        `to ${FROZEN_CHANGES_FILE}. For any other change, stop and tell the operator. ` +
        `Never edit ${FREEZE_DIGESTS_FILE} or ${FROZEN_PATHS_FILE} to pass: only the operator changes what is frozen.`,
    );
  }
  return violations;
}

const prefixesByFeature: FrozenPathPrefixesByFeature = JSON.parse(readTracked(FROZEN_PATHS_FILE));
const freezeDigestByFeature: DigestByFeature = JSON.parse(readTracked(FREEZE_DIGESTS_FILE));
const changeRecords: Partial<FrozenChangeRecord>[] = JSON.parse(readTracked(FROZEN_CHANGES_FILE));
const trackedPaths = trackedFiles(/./);
const currentDigestByFeature = currentDigestByFeatureOf(trackedPaths, prefixesByFeature);

test('every frozen path prefix matches a tracked file and every frozen feature has a freeze digest', () => {
  const problems: string[] = [];
  for (const [feature, pathPrefixes] of Object.entries(prefixesByFeature)) {
    for (const pathPrefix of pathPrefixes) {
      if (trackedPaths.some((repoPath) => repoPath.startsWith(pathPrefix))) continue;
      problems.push(`${FROZEN_PATHS_FILE}: "${pathPrefix}" of ${feature} matches no tracked file`);
    }
    if (freezeDigestByFeature[feature] !== undefined) continue;
    problems.push(
      `${FREEZE_DIGESTS_FILE}: ${feature} has no freeze digest. Only the operator freezes a feature; on their word, record ${currentDigestByFeature[feature]}. ` +
        'A feature that is already frozen never gets a new freeze digest.',
    );
  }
  for (const feature of Object.keys(freezeDigestByFeature)) {
    if (prefixesByFeature[feature] !== undefined) continue;
    problems.push(`${FREEZE_DIGESTS_FILE}: ${feature} is not a feature of ${FROZEN_PATHS_FILE}`);
  }
  assert.deepEqual(problems, []);
});

test('every frozen change record names a frozen feature, a digest, an allowed class and a summary', () => {
  assert.deepEqual(changeRecordProblemsIn(changeRecords, Object.keys(prefixesByFeature)), []);
});

test('no frozen feature changed without a crash, data-loss or security change record', () => {
  assert.deepEqual(frozenChangeViolationsIn({ currentDigestByFeature, freezeDigestByFeature, changeRecords }), []);
});

test('frozen-features gate fails on planted changes with the feature, the new digest and the allowed classes', () => {
  const plantedPath = 'public/planted/planted-view.ts';
  const digestAtFreeze = digestOfFrozenFiles([{ path: plantedPath, bytes: Buffer.from('export const answer = 1;\n') }]);
  const digestAfterFix = digestOfFrozenFiles([{ path: plantedPath, bytes: Buffer.from('export const answer = 2;\n') }]);
  const digestAfterLaterEdit = digestOfFrozenFiles([{ path: plantedPath, bytes: Buffer.from('export const answer = 3;\n') }]);
  const plantedFreezeDigests = { planted: digestAtFreeze };
  const fixRecord: FrozenChangeRecord = { feature: 'planted', digest: digestAfterFix, class: 'crash', summary: 'planted crash fix' };
  const violationsWith = (currentDigest: string, plantedRecords: readonly FrozenChangeRecord[]) =>
    frozenChangeViolationsIn({ currentDigestByFeature: { planted: currentDigest }, freezeDigestByFeature: plantedFreezeDigests, changeRecords: plantedRecords });

  assert.deepEqual(violationsWith(digestAtFreeze, []), []);

  const unrecordedChange = violationsWith(digestAfterFix, []).join('\n');
  assert.ok(unrecordedChange.startsWith('planted: '), unrecordedChange);
  assert.ok(unrecordedChange.includes(digestAfterFix), unrecordedChange);
  for (const allowedClass of ALLOWED_CHANGE_CLASSES) assert.ok(unrecordedChange.includes(allowedClass), unrecordedChange);
  assert.ok(unrecordedChange.includes(`Never edit ${FREEZE_DIGESTS_FILE}`), unrecordedChange);

  assert.deepEqual(violationsWith(digestAfterFix, [fixRecord]), []);
  assert.equal(violationsWith(digestAfterLaterEdit, [fixRecord]).length, 1);

  assert.deepEqual(changeRecordProblemsIn([fixRecord], ['planted']), []);
  const badRecords = [{ ...fixRecord, class: 'feature' }, { ...fixRecord, feature: 'packs' }, { ...fixRecord, summary: ' ' }, { ...fixRecord, digest: 'abc' }, {}];
  const recordProblems = changeRecordProblemsIn(badRecords, ['planted']);
  assert.equal(recordProblems.length, 8, recordProblems.join('\n'));
  assert.ok(recordProblems[0]?.includes('class "feature" is not accepted'), recordProblems.join('\n'));

  const digestOfBytes = (fileBytes: Buffer) => digestOfFrozenFiles([{ path: plantedPath, bytes: fileBytes }]);
  assert.equal(digestOfBytes(Buffer.from('first\r\nsecond\r\n')), digestOfBytes(Buffer.from('first\nsecond\n')));
  assert.notEqual(digestOfBytes(Buffer.from([NUL_BYTE, CARRIAGE_RETURN, LINE_FEED])), digestOfBytes(Buffer.from([NUL_BYTE, LINE_FEED])));

  const firstFile = { path: 'public/planted/a.ts', bytes: Buffer.from('a') };
  const secondFile = { path: 'public/planted/b.ts', bytes: Buffer.from('b') };
  assert.notEqual(digestOfFrozenFiles([firstFile]), digestOfFrozenFiles([firstFile, secondFile]));
  assert.equal(digestOfFrozenFiles([firstFile, secondFile]), digestOfFrozenFiles([secondFile, firstFile]));
});
