import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLaneLedger } from '../server/usage/usage-lane-ledger.ts';

const RECORDED_AT_MS = Date.UTC(2026, 11, 1);

test('a usage lane ledger a newer version wrote keeps what this version cannot read, and one of another version is set aside', async () => {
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
    assert.deepEqual([...newerLedger.laneMap().values()].sort(), ['build', 'plan', 'review']);
    const reloadedLedger = createLaneLedger({ ledgerPath: newerLedgerPath, nowFn: () => RECORDED_AT_MS });
    reloadedLedger.record('later', 'review');
    await reloadedLedger.whenIdle();
    assert.deepEqual([...reloadedLedger.laneMap().values()].sort(), ['build', 'plan', 'review']);
    assert.equal(JSON.parse(fs.readFileSync(newerLedgerPath, 'utf8')).entries.length, 3);

    const otherVersionPath = path.join(folder, 'other-version.json');
    const otherVersionContent = JSON.stringify({ version: 2, lanes: { kept: 'build' } });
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
