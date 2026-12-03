import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { appendJsonLine, appendJsonLines } from '../server/json-file.ts';
import { appendTraceNoticeSync } from '../server/trace/trace-record-store.ts';

function tempFile(name: string): { dir: string; filePath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-append-'));
  return { dir, filePath: path.join(dir, name) };
}

function parsedField(filePath: string, field: string): unknown[] {
  return fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean)
    .map((line) => {
      const record: unknown = JSON.parse(line);
      if (typeof record !== 'object' || record === null || !(field in record)) return null;
      return record[field as keyof typeof record];
    });
}

test('concurrent appends to one path land whole and in call order', async () => {
  const { dir, filePath } = tempFile('canon-202608.jsonl');
  try {
    const writes: Promise<void>[] = [];
    for (let index = 0; index < 50; index += 1) {
      writes.push(appendJsonLine(filePath, { index, filler: 'x'.repeat(1024) }, { mkdir: true }));
    }
    await Promise.all(writes);
    assert.equal(fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean).length, 50);
    assert.deepEqual(parsedField(filePath, 'index'), writes.map((_value, index) => index));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('records appended after a line a crash cut off each read back as their own line', async () => {
  const { dir, filePath } = tempFile('session.jsonl');
  try {
    fs.writeFileSync(filePath, '{"index":0}\n{"index":"cut-of');
    await appendJsonLines(filePath, [{ index: 1 }, { index: 2 }]);
    await appendJsonLine(filePath, { index: 3 });
    const tracePath = path.join(dir, 'trace-session.jsonl');
    fs.writeFileSync(tracePath, '{"kind":"notice","te');
    assert.equal(appendTraceNoticeSync({ traceDirectory: dir, sessionId: 'trace-session', vendorSessionId: 'vendor', text: 'kept notice', ts: 1 }), true);
    const parsedLines = (content: string) => content.split('\n').filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line) as unknown];
      } catch {
        return [];
      }
    });
    assert.deepEqual(parsedLines(fs.readFileSync(filePath, 'utf8')), [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }]);
    assert.deepEqual(parsedLines(fs.readFileSync(tracePath, 'utf8')).map((record) => (record as { text?: unknown }).text), ['kept notice']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
