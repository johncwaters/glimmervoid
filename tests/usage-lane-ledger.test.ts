import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLaneLedger, createLaneMapReader } from '../server/usage/usage-lane-ledger.ts';
import { GLIMMERVOID_STATE_NAMES, PAIRINGS_FILENAME } from '../server/core/glimmervoid-state-core.ts';
import { PairingsFile } from '../shared/contracts/pairings.ts';
import { OwnedPathsLedger } from '../shared/contracts/owned-paths.ts';
import { VersionOneEntriesDocument } from '../shared/contracts/versioned-entries.ts';

const RECORDED_AT_MS = Date.UTC(2026, 11, 1);

test('a usage lane ledger a newer version wrote keeps what this version cannot read, one that stops being readable leaves the lanes read before, and one of another version is set aside', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-usage-lanes-'));
  try {
    const newerLedgerPath = path.join(folder, 'newer.json');
    const entryWithUnknownKey = { vendor: 'claude', sessionId: 'later', lane: 'review', ts: RECORDED_AT_MS, weight: 2 };
    fs.writeFileSync(newerLedgerPath, JSON.stringify({ version: 1, laneColors: { review: 'blue' }, entries: [entryWithUnknownKey, { vendor: 'claude', sessionId: 'kept', lane: 'build', ts: RECORDED_AT_MS }] }));
    const newerLedger = createLaneLedger({ ledgerPath: newerLedgerPath, nowFn: () => RECORDED_AT_MS });
    newerLedger.record('fresh', 'plan');
    await newerLedger.whenIdle();
    const written = JSON.parse(fs.readFileSync(newerLedgerPath, 'utf8'));
    assert.deepEqual(written.laneColors, { review: 'blue' });
    assert.deepEqual(written.entries.filter((entry: { sessionId: string }) => entry.sessionId === 'later'), [entryWithUnknownKey]);
    assert.deepEqual(written.entries.map((entry: { sessionId: string }) => entry.sessionId).sort(), ['fresh', 'kept', 'later']);
    const readLaneByKey = createLaneMapReader({ ledgerPath: newerLedgerPath, laneLog: { warn: () => {} } });
    assert.deepEqual([...(await readLaneByKey()).values()].sort(), ['build', 'plan', 'review']);
    const reloadedLedger = createLaneLedger({ ledgerPath: newerLedgerPath, nowFn: () => RECORDED_AT_MS });
    reloadedLedger.record('later', 'review');
    await reloadedLedger.whenIdle();
    assert.equal(JSON.parse(fs.readFileSync(newerLedgerPath, 'utf8')).entries.length, 3);
    fs.writeFileSync(newerLedgerPath, 'not json');
    assert.deepEqual([...(await readLaneByKey()).values()].sort(), ['build', 'plan', 'review']);

    const otherVersionPath = path.join(folder, 'other-version.json');
    const otherVersionContent = JSON.stringify({ version: 2, entries: [], lanes: { kept: 'build' } });
    fs.writeFileSync(otherVersionPath, otherVersionContent);
    const otherVersionLedger = createLaneLedger({ ledgerPath: otherVersionPath, nowFn: () => RECORDED_AT_MS });
    otherVersionLedger.record('fresh', 'plan');
    await otherVersionLedger.whenIdle();
    const setAsideCopies = fs.readdirSync(folder).filter((name) => name.startsWith('other-version.json') && name !== 'other-version.json');
    assert.deepEqual(setAsideCopies.map((name) => fs.readFileSync(path.join(folder, name), 'utf8')), [otherVersionContent]);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('a pairings, usage-lanes or owned-paths schema after version 1 must move to a new file name, because builds up to v0.70.1 never read the version and would overwrite it', () => {
  const versionOneFiles = [
    { fileName: 'pairings.json', schema: PairingsFile, versionOneDocument: { version: 1, pending: [], devices: [] } },
    { fileName: 'usage-lanes.json', schema: VersionOneEntriesDocument, versionOneDocument: { version: 1, entries: [] } },
    { fileName: 'owned-paths.json', schema: OwnedPathsLedger, versionOneDocument: { version: 1, entries: [] } },
  ];
  assert.equal(PAIRINGS_FILENAME, 'pairings.json');
  for (const { fileName, schema, versionOneDocument } of versionOneFiles) {
    assert.equal(GLIMMERVOID_STATE_NAMES.some((stateName) => stateName === fileName), true, `${fileName} keeps its name while its schema is version 1`);
    assert.equal(schema.safeParse(versionOneDocument).success, true, `${fileName} is still read as version 1`);
    assert.equal(schema.safeParse({ ...versionOneDocument, version: 2 }).success, false, `${fileName} read a version after 1 under the same name`);
  }
});
