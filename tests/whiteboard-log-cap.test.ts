import assert from 'node:assert/strict';
import test from 'node:test';
import { changesForReader, connectSession, markRead, recordPut, shownCardUpdateRefusalOf, unreadChangeRefusalOf } from '../server/core/whiteboard-store-core.ts';
import { Op } from '../shared/contracts/whiteboard.ts';
import type { BoardRecord } from '../shared/contracts/whiteboard.ts';
import { applyOps, createBoard } from '../shared/contracts/whiteboard-ops-core.ts';
import { WHITEBOARD_LIMITS } from '../shared/whiteboard-constants.ts';

const WRITER = { id: 'log-cap-writer', name: 'writer' };
const IDLE_ID = 'log-cap-idle';
const READER_ID = 'log-cap-reader';

function putAs(record: BoardRecord, rawOps: unknown[], author: { id: string; name: string } = WRITER): BoardRecord {
  const applied = applyOps(record.board, rawOps.map((rawOp) => Op.parse(rawOp)), author, 1);
  if (!applied.ok) throw new Error(applied.error);
  return recordPut(record, applied);
}

function boxAdd(id: string) {
  return { op: 'add', element: { kind: 'box', id, title: id, place: { at: { x: 0, y: 0 } } } };
}

function emptyRecord(): BoardRecord {
  return { board: createBoard({ id: 'log-cap-board', title: 'log cap', nowMs: 1 }), log: [], cursorBySessionId: {}, createdBy: null };
}

function connectedAndRead(record: BoardRecord, sessionIds: string[]): BoardRecord {
  return sessionIds.reduce((connecting, sessionId) => markRead(connectSession(connecting, sessionId), sessionId), record);
}

function boxAdds(prefix: string, count: number) {
  return Array.from({ length: count }, (_, boxIndex) => boxAdd(`${prefix}-${boxIndex}`));
}

test('a board log stays capped while a connected session never reads, and that session reads again before it edits', () => {
  let record = emptyRecord();
  record = putAs(record, [boxAdd('kept-box')]);
  record = markRead(markRead(connectSession(connectSession(record, IDLE_ID), READER_ID), IDLE_ID), READER_ID);
  const roundCount = WHITEBOARD_LIMITS.logEntries;
  for (let round = 0; round < roundCount; round += 1) {
    record = putAs(putAs(record, [boxAdd(`round-${round}`)]), [{ op: 'remove', id: `round-${round}` }]);
    if (round % 100 === 0) record = markRead(record, READER_ID);
  }
  const keptBox = new Map([['kept-box', record.board.elements.get('kept-box') ?? null]]);

  assert.ok(record.log.length <= WHITEBOARD_LIMITS.logEntries, `the log holds ${record.log.length} changes`);
  assert.match(unreadChangeRefusalOf(record, IDLE_ID, keptBox) ?? '', /whiteboard get/, 'the idle session must read before it edits');
  assert.equal(unreadChangeRefusalOf(markRead(record, IDLE_ID), IDLE_ID, keptBox), null, 'one read lets it edit again');
  assert.ok((record.cursorBySessionId[READER_ID] ?? -1) >= 0, 'a session that kept reading keeps its cursor');
});

test('a session that wrote every dropped change keeps editing, and one that missed them still sees what was kept', () => {
  const operator = { id: 'operator', name: 'operator' };
  let record = connectedAndRead(emptyRecord(), [WRITER.id, IDLE_ID]);
  record = markRead(putAs(record, [boxAdd('operator-box')], operator), WRITER.id);
  record = putAs(record, boxAdds('own', WHITEBOARD_LIMITS.logEntries + 1));
  const ownBox = new Map([['own-5', record.board.elements.get('own-5') ?? null]]);

  assert.equal(unreadChangeRefusalOf(record, WRITER.id, ownBox), null, 'the writer of the dropped changes is not reset');
  assert.ok(changesForReader(record, IDLE_ID).some((change) => change.elementId === 'own-2000'), 'changes still in the log stay unread for the reset session');
});

test('an own file card is not re-shown over an edit the cap dropped', () => {
  const operator = { id: 'operator', name: 'operator' };
  const card = { op: 'add', element: { kind: 'box', id: 'card', title: 'card', place: { at: { x: 0, y: 0 } }, media: { kind: 'doc', asset: 'a'.repeat(64), mime: 'text/markdown', width: 100, height: 100, source: { from: 'file', path: '/card.md', sessionId: IDLE_ID } } } };
  let record = connectedAndRead(emptyRecord(), [IDLE_ID]);
  record = markRead(putAs(record, [card], { id: IDLE_ID, name: 'idle' }), IDLE_ID);
  record = putAs(record, [{ op: 'set', id: 'card', fields: { title: 'operator retitled' } }], operator);
  record = putAs(record, boxAdds('operator', WHITEBOARD_LIMITS.logEntries), operator);

  assert.match(shownCardUpdateRefusalOf(record, IDLE_ID, 'card') ?? '', /whiteboard get/);
});
