import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import type { Server } from 'node:http';
import { utils as workbookUtils, write as writeWorkbook } from '@stackline/xlsx';
import { z } from 'zod';

import { createBackend } from '../server/backend/backend.ts';
import { AGENT_REPLY_SCHEMAS, AGENT_URL_ENV } from '../shared/contracts/session.ts';
import { runAgentApiCli } from '../server/agent-api-cli.ts';
import { Board, BOARD_DECK_MIME, BOARD_WORKBOOK_UNPACKED_CAP_BYTES, boardMediaOriginalFilename, BOARD_PAGE_ARROW_MESSAGE, BOARD_PAGE_ESCAPE_MESSAGE, BOARD_PAGE_GESTURE_MESSAGE, BOARD_FILE_VERSION, BOARD_PAGE_PARAMS_MESSAGE, BoardOutline, BoardRegion, BoxMedia, BOARD_SHEET_CAP_BYTES, Element, Op, OperatorOp, pointOfBox, sparseElement, WHITEBOARD_LIMITS } from '../shared/contracts/whiteboard.ts';
import { boundPort, closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { closeSocket, dashboardClient, openRecordingSocket, waitForMessage } from './helpers/dashboard-ws.ts';
import type { Backend } from './helpers/lanes.ts';
import { agentIngressBase, settleBackendShutdown } from './helpers/lanes.ts';
import { createCodemapService } from '../server/codemap/codemap-wiring.ts';
import { createBoardAsks } from '../server/whiteboard/board-ask.ts';
import { CODEMAP_AUTHOR } from '../shared/contracts/whiteboard-ops-core.ts';
import { createTaskTitleRefiner } from '../server/task-title-refiner.ts';
import { openBoardStore, openWhiteboardWiring, restartWhiteboardWiring } from './helpers/whiteboard-closables.ts';
import { planSteps } from '../shared/whiteboard-plan-core.ts';
import { createPlanRuns } from '../server/plan-run-wiring.ts';
import { SPAWN_START_WAIT_LIMIT_MS } from '../server/agent-api/agent-spawn.ts';
import { clock } from '../shared/clock.ts';
import type { PlanRunPorts } from '../server/plan-run-wiring.ts';
import { EventEmitter } from 'node:events';
import { parseSheetText, serializeEditedSheet } from '../shared/sheet-csv-core.ts';
import { decideShownKind } from '../server/core/shown-files-core.ts';
import { boardIndexOf, copyOfElements, dropElement } from '../shared/whiteboard-board-index.ts';
import { layoutBoard } from '../shared/whiteboard-layout-core.ts';
import { execFileAsync } from '../server/child-process-safe.ts';
import { resolveFfmpegPath, stableLauncherPath } from '../server/runtime-paths.ts';
import { waitFor } from './helpers/wait-for.ts';
import { headlessBrowserPathsFor } from '../server/core/open-launch-core.ts';
import { fitsOneUndoPut, undoPutOf, undoStepOf } from '../shared/contracts/whiteboard-undo-core.ts';
import type { DiffBefore } from '../shared/contracts/control/whiteboard-messages.ts';
import { ClientMessage } from '../shared/contracts/control-messages.ts';
import type { WhiteboardPatch } from '../shared/contracts/control/whiteboard-messages.ts';
import { glimmervoidStatePath } from '../server/glimmervoid-state.ts';

const PLANNER_ID = 'whiteboard-planner';
const BUILDER_ID = 'whiteboard-builder';
const LEAVER_ID = 'whiteboard-leaver';

interface BootedBackend {
  server: Server;
  backend: Backend;
  base: string;
  agentBase: string;
}

const fixture: { tmpDir: string; configPath: string; prevEnv: string | undefined; booted: BootedBackend | null } = {
  tmpDir: '', configPath: '', prevEnv: undefined, booted: null,
};

function zipOfOneEntry(entryName: string, unpackedBytes: Buffer): Buffer {
  const nameBytes = Buffer.from(entryName, 'utf8');
  const deflatedBytes = zlib.deflateRawSync(unpackedBytes);
  const sizes = Buffer.alloc(12);
  sizes.writeUInt32LE(zlib.crc32(unpackedBytes), 0);
  sizes.writeUInt32LE(deflatedBytes.length, 4);
  sizes.writeUInt32LE(unpackedBytes.length, 8);
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8);
  sizes.copy(localHeader, 14);
  localHeader.writeUInt16LE(nameBytes.length, 26);
  const directoryEntry = Buffer.alloc(46);
  directoryEntry.writeUInt32LE(0x02014b50, 0);
  directoryEntry.writeUInt16LE(20, 4);
  directoryEntry.writeUInt16LE(20, 6);
  directoryEntry.writeUInt16LE(8, 10);
  sizes.copy(directoryEntry, 16);
  directoryEntry.writeUInt16LE(nameBytes.length, 28);
  const directoryOffset = localHeader.length + nameBytes.length + deflatedBytes.length;
  const endOfDirectory = Buffer.alloc(22);
  endOfDirectory.writeUInt32LE(0x06054b50, 0);
  endOfDirectory.writeUInt16LE(1, 8);
  endOfDirectory.writeUInt16LE(1, 10);
  endOfDirectory.writeUInt32LE(directoryEntry.length + nameBytes.length, 12);
  endOfDirectory.writeUInt32LE(directoryOffset, 16);
  return Buffer.concat([localHeader, nameBytes, deflatedBytes, directoryEntry, nameBytes, endOfDirectory]);
}

async function boot(): Promise<BootedBackend> {
  process.env.GLIMMERVOID_CONFIG = fixture.configPath;
  const server = http.createServer();
  const backend = createBackend(server, { staticDir: null });
  server.on('request', backend.app);
  await listenOnLoopback(server);
  return { server, backend, base: `http://127.0.0.1:${boundPort(server)}`, agentBase: await agentIngressBase(backend) };
}

async function shutDown(booted: BootedBackend | null): Promise<void> {
  if (!booted) return;
  await settleBackendShutdown(booted.backend);
  booted.server.closeAllConnections();
  await closeServer(booted.server);
}

function running(): BootedBackend {
  if (!fixture.booted) throw new Error('the backend was never booted');
  return fixture.booted;
}

async function whiteboard(sessionId: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const { agentBase, backend } = running();
  const token = backend.getSession(sessionId)?.agentToken;
  assert.ok(token, `${sessionId} was minted an agent token`);
  const response = await fetch(`${agentBase}/agent/${sessionId}/whiteboard`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const reply: Record<string, unknown> = await response.json();
  assert.ok(AGENT_REPLY_SCHEMAS.whiteboard.safeParse(reply).success, `the reply keeps its contract: ${JSON.stringify(reply)}`);
  return { status: response.status, body: reply };
}

function pointOfStored(element: Record<string, unknown> | undefined): unknown {
  const place = element?.place;
  return typeof place === 'object' && place !== null && 'at' in place ? place.at : null;
}

async function boardOf(sessionId: string, boardId: string) {
  const reply = await whiteboard(sessionId, { sub: 'get', board: boardId });
  assert.equal(reply.status, 200);
  const body = reply.body as { board: unknown; changes: { summary: string }[] };
  const parsed = Board.parse(body.board);
  const board: { version: number; elements: Record<string, Record<string, unknown>> } = { ...parsed, elements: parsed.elements.toJSON() };
  return { ...body, board };
}

const plannerBoardIds: string[] = [];

async function newBoard(title: string): Promise<string> {
  for (const earlierBoardId of plannerBoardIds.splice(0)) await whiteboard(PLANNER_ID, { sub: 'disconnect', board: earlierBoardId });
  const created = await whiteboard(PLANNER_ID, { sub: 'new', title });
  assert.equal(created.status, 200);
  const board = created.body.board as { id: string };
  plannerBoardIds.push(board.id);
  return board.id;
}

test.before(async () => {
  fixture.prevEnv = process.env.GLIMMERVOID_CONFIG;
  fixture.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-whiteboard-'));
  const projects = [PLANNER_ID, BUILDER_ID, LEAVER_ID].map((id) => {
    const projectDir = path.join(fixture.tmpDir, id);
    fs.mkdirSync(projectDir);
    return { id, name: id, path: projectDir };
  });
  fixture.configPath = path.join(fixture.tmpDir, 'config.json');
  fs.writeFileSync(fixture.configPath, JSON.stringify({ projects, repoRoots: [], autoResume: false }, null, 2), 'utf8');
  fixture.booted = await boot();
});

test.after(async () => {
  await shutDown(fixture.booted);
  fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
  if (fixture.prevEnv == null) delete process.env.GLIMMERVOID_CONFIG;
  if (fixture.prevEnv != null) process.env.GLIMMERVOID_CONFIG = fixture.prevEnv;
});

test('an agent builds a board of boxes, wires, frames, notes and boxes marked added, and removing a box takes its wires but leaves the note boxes about it', async () => {
  const boardId = await newBoard('knowledge writer');
  const built = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'parse', title: 'Parse', place: { at: { x: 40, y: 234 } }, lines: [{ text: 'reads the feed' }, { text: 'skips drafts', muted: true }] } },
    { op: 'add', element: { kind: 'box', id: 'store', title: 'Store', place: { at: { x: 350, y: 110 } } } },
    { op: 'add', element: { kind: 'box', id: 'later', title: 'Later', place: { near: { of: 'store', side: 'bottom', gap: 30 } }, change: 'added' } },
    { op: 'add', element: { kind: 'wire', id: 'w1', from: 'parse', to: 'store', dashed: true, label: 'on retry' } },
    { op: 'add', element: { kind: 'frame', id: 'core', title: 'Core', contains: ['parse', 'store'] } },
    { op: 'add', element: { kind: 'box', id: 'n1', shape: 'note', title: 'what about retries?', place: { at: { x: 594, y: 110 } } } },
    { op: 'add', element: { kind: 'wire', id: 'n1-to-store', from: 'n1', to: 'store', dashed: true } },
    { op: 'add', element: { kind: 'box', id: 'aside', shape: 'note', title: 'retry budget?', place: { at: { x: 700, y: 500 } } } },
    { op: 'set', id: 'parse', fields: { place: { at: { x: 40, y: 234 } } } },
  ] });
  assert.equal(built.status, 200);
  assert.equal(built.body.warnings, undefined);

  const blocked = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'later', fields: { place: { at: { x: 250, y: 110 } } } }] });
  assert.equal(blocked.status, 200);
  assert.ok((blocked.body.warnings as string[] | undefined)?.includes('wire w1 runs through box later'), JSON.stringify(blocked.body));

  const removed = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'remove', id: 'store' }] });
  assert.equal(removed.status, 200);
  const { board } = await boardOf(PLANNER_ID, boardId);
  assert.deepEqual(Object.keys(board.elements).sort(), ['aside', 'core', 'later', 'n1', 'parse']);
  assert.equal(board.elements.aside?.shape, 'note');
  assert.deepEqual([board.elements.aside?.author, board.elements.aside?.lines ?? []], [PLANNER_ID, []], 'a note box an agent adds carries its author and keeps its lines its own');
  assert.deepEqual(board.elements.core?.contains, ['parse']);
  assert.deepEqual(board.elements.parse?.place, { at: { x: 40, y: 234 } });
  assert.equal(board.elements.later?.change, 'added');
});

test('an agent is refused a change to an element another writer changed since its last read, lands it once it reads, and the other writer gets every change to the element in one line', async () => {
  const boardId = await newBoard('shared edits');
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'connect', board: boardId })).status, 200);
  await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'parse', title: 'Parse', place: { at: { x: 40, y: 40 } } } }] });
  await boardOf(PLANNER_ID, boardId);
  await boardOf(BUILDER_ID, boardId);

  await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'parse', fields: { title: 'Parse feed' } }] });
  const blindRemove = await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'remove', id: 'parse' }] });
  assert.equal(blindRemove.status, 409);
  assert.match(String(blindRemove.body.error), new RegExp(`parse changed since this session last read the board \\(${PLANNER_ID} renamed "Parse" to "Parse feed"\\)`));
  const blindSet = await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'parse', fields: { lines: [{ text: 'by the builder' }] } }] });
  assert.equal(blindSet.status, 409);
  await whiteboard(BUILDER_ID, { sub: 'get', board: boardId, peek: true });
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'parse', fields: { lines: [{ text: 'by the builder' }] } }] })).status, 409, 'a peek is not a read');
  assert.equal((await boardOf(PLANNER_ID, boardId)).board.elements.parse?.title, 'Parse feed', 'a refused put changes nothing');

  await boardOf(BUILDER_ID, boardId);
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'parse', fields: { lines: [{ text: 'by the builder' }] } }] })).status, 200);
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'parse', fields: { title: 'Parse and store' } }] })).status, 200, 'its own changes since its read do not block it');

  await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'gone', title: 'Gone', place: { at: { x: 40, y: 300 } } } }] });
  await boardOf(BUILDER_ID, boardId);
  await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'remove', id: 'gone' }] });
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'gone', title: 'Back', place: { at: { x: 40, y: 300 } } } }] })).status, 409, 'an unread removal is not undone by an add');
  await whiteboard(BUILDER_ID, { sub: 'disconnect', board: boardId });
  await whiteboard(BUILDER_ID, { sub: 'connect', board: boardId });
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'parse', fields: { tone: 'blue' } }] })).status, 409, 'a fresh connect is not a read');
  await boardOf(BUILDER_ID, boardId);

  const plannerView = await boardOf(PLANNER_ID, boardId);
  assert.equal(plannerView.board.elements.parse?.title, 'Parse and store');
  assert.deepEqual(plannerView.board.elements.parse?.lines, [{ text: 'by the builder', muted: false, style: 'text', key: null }]);
  assert.deepEqual(plannerView.changes.map((change) => change.summary), [
    `${BUILDER_ID} changed lines of "Parse feed"; ${BUILDER_ID} renamed "Parse feed" to "Parse and store"`,
  ]);
  assert.deepEqual((await boardOf(PLANNER_ID, boardId)).changes, [], 'a get marks the summaries read');

  await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'n1', shape: 'note', title: 'keep prod', place: { at: { x: 400, y: 400 } } } }] });
  await boardOf(BUILDER_ID, boardId);
  await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'n1', fields: { title: 'drop prod' } }] });
  const rewritten = (await boardOf(PLANNER_ID, boardId)).board.elements.n1;
  assert.deepEqual([rewritten?.title, rewritten?.author], ['drop prod', BUILDER_ID], 'a rewritten note is signed by its rewriter');

  await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'n1', fields: { author: 'operator' } }] });
  assert.equal((await boardOf(PLANNER_ID, boardId)).board.elements.n1?.author, BUILDER_ID, 'an agent cannot sign a note as someone else');

  await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'n1', fields: { tone: 'pink' } }] });
  assert.equal((await boardOf(PLANNER_ID, boardId)).board.elements.n1?.author, PLANNER_ID, 'any agent edit signs the note, not only a text edit');
});

test('an agent is refused every element another writer restacked, and past the change log threshold, even across a restart, it must read the board again before it edits and is told older changes were dropped', async () => {
  const boardId = await newBoard('busy board');
  const boxAt = (id: string, x: number, y = 40) => ({ op: 'add', element: { kind: 'box', id, title: id, place: { at: { x, y } } } });
  await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [boxAt('a', 40), boxAt('b', 300), boxAt('c', 600)] });
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'connect', board: boardId })).status, 200);
  await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [boxAt('mine', 900)] });
  await boardOf(BUILDER_ID, boardId);
  await boardOf(PLANNER_ID, boardId);
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'order', ids: ['a', 'b', 'c'], to: 'front' }] })).status, 200);
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'c', fields: { tone: 'blue' } }] })).status, 409, 'the last restacked id is caught, not only the first');
  await boardOf(BUILDER_ID, boardId);

  const fillerCount = 1100;
  const fillerIds = Array.from({ length: fillerCount }, (_, fillerIndex) => `filler-${fillerIndex}`);
  await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'a', fields: { title: 'early edit' } }] });
  await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: fillerIds.map((fillerId, fillerIndex) => boxAt(fillerId, (fillerIndex % 50) * 300, 100000 + Math.floor(fillerIndex / 50) * 200)) });
  for (const tone of ['pink', 'blue']) await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: fillerIds.map((fillerId) => ({ op: 'set', id: fillerId, fields: { tone } })) });
  await shutDown(fixture.booted);
  fixture.booted = await boot();

  assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'mine', fields: { tone: 'green' } }] })).status, 409, 'past the threshold even its own box waits for a read');
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'a', fields: { tone: 'green' } }] })).status, 409, 'an element another writer changed waits for the read too');
  const summaries = ((await whiteboard(BUILDER_ID, { sub: 'get', board: boardId })).body.changes as { summary: string }[]).map((change) => change.summary);
  assert.deepEqual([summaries.length, summaries.some((summary) => summary.includes('older changes were dropped'))], [fillerCount + 1, true], 'every kept change is listed once, behind a note that older ones were dropped');
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'mine', fields: { tone: 'green' } }] })).status, 200, 'one read lets it edit again');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'a', fields: { tone: 'violet' } }] })).status, 200, 'the writer of every dropped change keeps editing');
});

test('a malformed or over-limit put is refused whole with a reason and the board is unchanged', async () => {
  const boardId = await newBoard('refusals');
  const before = await boardOf(PLANNER_ID, boardId);

  const strandedBox = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'ok', title: 'Fine', place: { at: { x: 40, y: 40 } } } },
    { op: 'add', element: { kind: 'box', id: 'lost', title: 'Lost' } },
  ] });
  assert.equal(strandedBox.status, 400);
  assert.match(String(strandedBox.body.error), /a box needs a place/);

  const gridOps = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'columns', columns: [{ id: 'intake', title: 'Intake' }] }] });
  assert.equal(gridOps.status, 400);

  const tooMany = Array.from({ length: WHITEBOARD_LIMITS.opsPerPut + 1 }, (_, index) => ({ op: 'add', element: { kind: 'box', id: `b${index}`, title: 'Box', place: { at: { x: 40, y: 40 } } } }));
  const overLimit = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: tooMany });
  assert.equal(overLimit.status, 400);
  assert.match(String(overLimit.body.error), new RegExp(`at most ${WHITEBOARD_LIMITS.opsPerPut} ops`));

  const overfullNote = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'n1', shape: 'note', title: 'mine', place: { at: { x: 40, y: 40 } }, lines: Array.from({ length: WHITEBOARD_LIMITS.linesPerBox + 1 }, () => ({ text: 'pad' })) } },
  ] });
  assert.equal(overfullNote.status, 400);
  assert.match(String(overfullNote.body.error), new RegExp(`a box holds at most ${WHITEBOARD_LIMITS.linesPerBox} lines`));

  const unnamedRename = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'renamed', title: 'New name', place: { at: { x: 40, y: 40 } }, change: 'relabeled' } },
  ] });
  assert.equal(unnamedRename.status, 400);
  assert.match(String(unnamedRename.body.error), /box renamed is relabeled, so give its old title in was/);

  const after = await boardOf(PLANNER_ID, boardId);
  assert.equal(after.board.version, before.board.version);
  assert.deepEqual(after.board.elements, {});
});

test('a put larger than other agent requests but inside the put limit lands, and one past the limit gets a reason', async () => {
  const boardId = await newBoard('big puts');
  const line = { text: 'x'.repeat(WHITEBOARD_LIMITS.line) };
  const boxesOf = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => ({
    op: 'add', element: { kind: 'box', id: `${prefix}${index}`, title: 'Box', place: { at: { x: 40, y: 40 } }, lines: Array.from({ length: WHITEBOARD_LIMITS.linesPerBox }, () => line) },
  }));

  const bytesPerOp = Buffer.byteLength(JSON.stringify(Op.array().parse(boxesOf(1, 'a0000'))));
  const inside = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: boxesOf(Math.floor(WHITEBOARD_LIMITS.putBytes / bytesPerOp) - 1, 'a') });
  assert.equal(inside.status, 200);

  const past = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: boxesOf(Math.ceil(WHITEBOARD_LIMITS.putBytes / bytesPerOp) + 1, 'b') });
  assert.equal(past.status, 413);
  assert.match(String(past.body.error), /nothing changed/);
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'delete', board: boardId })).status, 200);
});

test('the operator deletes a board from the dashboard and a connected agent is told it was deleted', async () => {
  const boardId = await newBoard('short lived');
  const client = await dashboardClient(boundPort(running().server));
  const control = await openRecordingSocket<{ type: string; requestId?: string; ok?: boolean; boardId?: string }>(client);
  control.ws.send(JSON.stringify({ type: 'whiteboard-delete', boardId, requestId: 'delete-1' }));
  const deleted = await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-result' && frame.requestId === 'delete-1', 'the delete reply');
  assert.equal(deleted.ok, true);
  await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-removed' && frame.boardId === boardId, 'the removal broadcast');
  await closeSocket(control.ws);

  const afterDelete = await whiteboard(PLANNER_ID, { sub: 'get', board: boardId });
  assert.equal(afterDelete.status, 404);
  assert.equal(afterDelete.body.error, 'that board was deleted');
});

test('a dashboard viewing one region of a board past the incremental layout floor gets only the elements there, then a diff naming each edit that touches it with its record, including a box moved in from far away', async () => {
  const boardId = await newBoard('streamed region');
  const fillerBoxCount = 2000;
  const placed = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    ...Array.from({ length: fillerBoxCount }, (_, fillerIndex) => ({ op: 'add', element: { kind: 'box', id: `filler-${fillerIndex}`, title: 'Filler', place: { at: { x: (fillerIndex % 50) * 300, y: 100000 + Math.floor(fillerIndex / 50) * 200 } } } })),
    { op: 'add', element: { kind: 'box', id: 'near', title: 'Near', place: { at: { x: 0, y: 0 } } } },
    { op: 'add', element: { kind: 'box', id: 'far', title: 'Far', place: { at: { x: 0, y: 0 } } } },
    { op: 'set', id: 'near', fields: { place: { at: { x: 40, y: 80 } } } },
    { op: 'set', id: 'far', fields: { place: { at: { x: 40000, y: 80 } } } },
  ] });
  assert.equal(placed.status, 200);
  type TileFrame = { type: string; requestId?: string; located?: { id: string; rect: { x: number } }[]; boardId?: string; version?: number; fromVersion?: number; chrome?: unknown; tiles?: { elements: { element: { id: string } }[] }[]; diff?: { changed: { element: { id: string; titleLines?: string[]; x?: number }; record?: { title?: string } }[]; removedIds: string[] }; toVersion?: number; change?: { author: { id: string }; boxes: { id: string; title: string; rect: { x: number } }[] }; latestAgentChange?: { at: number; change: { author: { id: string }; boxes: { id: string; title: string; rect: { x: number } }[] } } | null };
  const client = await dashboardClient(boundPort(running().server));
  const control = await openRecordingSocket<TileFrame>(client);
  const chatOnly = await openRecordingSocket<TileFrame>(await dashboardClient(boundPort(running().server)));
  try {
    control.ws.send(JSON.stringify({ type: 'whiteboard-view', boardId, view: { x: 0, y: 0, width: 1200, height: 800 }, lod: 'full', knownVersion: null }));
    const tiles = await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-tiles' && frame.boardId === boardId, 'the first tiles');
    assert.notEqual(tiles.chrome, null);
    const shownIds = new Set(tiles.tiles?.flatMap((tile) => tile.elements.map((painted) => painted.element.id)));
    assert.ok(shownIds.has('near'));
    assert.equal(shownIds.has('far'), false);

    await whiteboard(PLANNER_ID, { sub: 'get', board: boardId });
    const renamed = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'near', fields: { title: 'Near now' } }, { op: 'set', id: 'far', fields: { title: 'Far now' } }] });
    assert.equal(renamed.status, 200);
    const renameDiff = await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-tile-diff' && frame.fromVersion === tiles.version, 'the rename diff');
    assert.deepEqual(renameDiff.diff?.changed.map((painted) => [painted.element.id, painted.element.titleLines?.join(' '), painted.record?.title]), [['near', 'Near now', 'Near now']]);
    const renameLocator = await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-agent-change' && frame.version === renamed.body.version, 'the rename agent change');
    assert.deepEqual([renameLocator.change?.author.id, renameLocator.change?.boxes.map((box) => [box.id, box.title, box.rect.x])], [PLANNER_ID, [['near', 'Near now', 40], ['far', 'Far now', 40000]]]);
    const unviewedLocator = await waitForMessage(chatOnly.received, (frame) => frame.type === 'whiteboard-agent-change' && frame.version === renamed.body.version, 'the rename agent change on a dashboard not viewing the board');
    assert.deepEqual(unviewedLocator.change, renameLocator.change);

    control.ws.send(JSON.stringify({ type: 'whiteboard-op', boardId, ops: [{ op: 'set', id: 'near', fields: { title: 'Near by hand' } }], requestId: 'operator-rename' }));
    const operatorDiff = await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-tile-diff' && frame.fromVersion === renamed.body.version, 'the operator rename diff');

    const movedIn = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'far', fields: { place: { at: { x: 400, y: 300 } } } }] });
    assert.equal(movedIn.status, 200);
    const boardLinkSentenceTo = (target: string) => new RegExp(`end your message to the operator about this board with the Markdown link \\[streamed region\\]\\(http://127\\.0\\.0\\.1:${boundPort(running().server)}/#board/${target}\\) `);
    assert.match(String(renamed.body.boardLinkNote), boardLinkSentenceTo(`${boardId}/near,far`));
    assert.match(String(movedIn.body.boardLinkNote), boardLinkSentenceTo(`${boardId}/far`));
    const readByAnotherAgent = await whiteboard(BUILDER_ID, { sub: 'get', board: boardId });
    assert.match(String(readByAnotherAgent.body.boardLinkNote), boardLinkSentenceTo(boardId));
    control.ws.send(JSON.stringify({ type: 'whiteboard-locate', boardId, boxIds: ['near', 'far', 'gone'], requestId: 'locate-linked-cards' }));
    const located = await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-read-result' && frame.requestId === 'locate-linked-cards', 'the located cards');
    assert.deepEqual(located.located?.map((box) => [box.id, box.rect.x]), [['near', 40], ['far', 400]]);
    const moveDiff = await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-tile-diff' && frame.fromVersion === operatorDiff.toVersion, 'the move diff');
    assert.deepEqual(moveDiff.diff?.changed.map((painted) => [painted.element.id, painted.element.x]), [['far', 400]]);
    await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-agent-change' && frame.version === movedIn.body.version, 'the move agent change');
    assert.equal([...control.received, ...chatOnly.received].some((frame) => frame.type === 'whiteboard-agent-change' && frame.version === operatorDiff.toVersion), false);

    const codemapCaller = { id: CODEMAP_AUTHOR.id, name: CODEMAP_AUTHOR.name, project: fixture.tmpDir };
    const redrawn = await running().backend.whiteboards.putWithoutReadCheck(codemapCaller, boardId, z.array(Op).parse([{ op: 'set', id: 'near', fields: { title: 'Near redrawn' } }]));
    assert.equal(redrawn.status, 200);
    const redrawnVersion = (redrawn.body as { version: number }).version;
    await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-tile-diff' && frame.toVersion === redrawnVersion, 'the code map redraw diff');
    assert.equal([...control.received, ...chatOnly.received].some((frame) => frame.type === 'whiteboard-agent-change' && frame.version === redrawnVersion), false);

    const lateOpener = await openRecordingSocket<TileFrame>(await dashboardClient(boundPort(running().server)));
    try {
      lateOpener.ws.send(JSON.stringify({ type: 'whiteboard-view', boardId, view: { x: 0, y: 0, width: 1200, height: 800 }, lod: 'full', knownVersion: null }));
      const lateTiles = await waitForMessage(lateOpener.received, (frame) => frame.type === 'whiteboard-tiles' && frame.boardId === boardId, 'the first tiles of a dashboard that opens the board after the change');
      assert.deepEqual([lateTiles.version, lateTiles.latestAgentChange?.change.author.id, lateTiles.latestAgentChange?.change.boxes.map((box) => [box.id, box.title, box.rect.x])], [redrawnVersion, PLANNER_ID, [['far', 'Far now', 400]]]);
    } finally {
      await closeSocket(lateOpener.ws);
    }
  } finally {
    await closeSocket(control.ws);
    await closeSocket(chatOnly.ws);
  }
});

test('an agent reads a board too large to return whole as an outline with the operator view in full, moves its own focus, and pages the rest by region, ids and text', async () => {
  const boardId = await newBoard('large outline');
  const gridBoxCount = WHITEBOARD_LIMITS.readPage + 60;
  const gridBoxes = Array.from({ length: gridBoxCount }, (_, boxIndex) => ({ op: 'add', element: { kind: 'box', id: `cell-${boxIndex}`, title: `Cell ${boxIndex}`, place: { at: { x: (boxIndex % 20) * 300, y: (boxIndex % 13) * 200 + Math.floor(boxIndex / 260) * 3000 } } } }));
  const placed = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [...gridBoxes, { op: 'add', element: { kind: 'box', id: 'far-away', title: 'Zebra lantern', place: { at: { x: 60000, y: 40 } } } }] });
  assert.equal(placed.status, 200);
  const ElementPage = z.object({ elements: z.array(z.object({ id: z.string() })), nextCursor: z.string().nullable() });
  const OutlineRead = ElementPage.extend({ outline: BoardOutline, focus: BoardRegion });
  const idsOf = (reply: { body: Record<string, unknown> }) => ElementPage.parse(reply.body).elements.map((element) => element.id);
  const focusOf = (reply: { body: Record<string, unknown> }) => OutlineRead.parse(reply.body).focus;

  const firstRead = await whiteboard(BUILDER_ID, { sub: 'get', board: boardId });
  const outline = OutlineRead.parse(firstRead.body);
  assert.equal(outline.outline.elementCount, gridBoxCount + 1);
  assert.equal(idsOf(firstRead).includes('far-away'), false);
  assert.ok(outline.outline.clustersOutsideFocus.some((cluster) => cluster.titles.includes('Zebra lantern')));

  const operatorView = { x: 59000, y: -200, width: 2000, height: 1200 };
  const client = await dashboardClient(boundPort(running().server));
  const control = await openRecordingSocket<{ type: string; boardId?: string }>(client);
  try {
    control.ws.send(JSON.stringify({ type: 'whiteboard-view', boardId, view: operatorView, lod: 'full', knownVersion: null }));
    await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-tiles' && frame.boardId === boardId, 'the operator view tiles');
    const operatorRead = await whiteboard(BUILDER_ID, { sub: 'get', board: boardId });
    assert.deepEqual(focusOf(operatorRead), operatorView);
    assert.deepEqual(idsOf(operatorRead), ['far-away']);

    const gridRegion = { x: -100, y: -100, width: 7000, height: 6000 };
    const gridFirstPage = await whiteboard(BUILDER_ID, { sub: 'get', board: boardId, region: gridRegion });
    const gridCursor = ElementPage.parse(gridFirstPage.body).nextCursor;
    assert.ok(gridCursor);
    control.received.length = 0;
    control.ws.send(JSON.stringify({ type: 'whiteboard-view', boardId, view: { ...operatorView, y: 0 }, lod: 'full', knownVersion: null }));
    await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-tiles' && frame.boardId === boardId, 'the panned view tiles');
    const gridSecondPage = await whiteboard(BUILDER_ID, { sub: 'get', board: boardId, cursor: gridCursor });
    assert.deepEqual(focusOf(gridSecondPage), gridRegion);
    assert.equal(new Set([...idsOf(gridFirstPage), ...idsOf(gridSecondPage)]).size, gridBoxCount);

    const ownFocus = { x: 0, y: 0, width: 700, height: 300 };
    await whiteboard(BUILDER_ID, { sub: 'get', board: boardId, region: ownFocus });
    const keptRead = await whiteboard(BUILDER_ID, { sub: 'get', board: boardId });
    assert.deepEqual(focusOf(keptRead), ownFocus);
    assert.ok(idsOf(keptRead).includes('cell-0'));

    const movedView = { ...operatorView, x: 58000 };
    control.received.length = 0;
    control.ws.send(JSON.stringify({ type: 'whiteboard-view', boardId, view: movedView, lod: 'full', knownVersion: null }));
    await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-tiles' && frame.boardId === boardId, 'the moved view tiles');
    const followedRead = await whiteboard(BUILDER_ID, { sub: 'get', board: boardId });
    assert.deepEqual(focusOf(followedRead), movedView);
  } finally {
    await closeSocket(control.ws);
  }

  const byText = await whiteboard(BUILDER_ID, { sub: 'query', board: boardId, text: 'zebra' });
  assert.deepEqual(idsOf(byText), ['far-away']);
  const byIds = await whiteboard(BUILDER_ID, { sub: 'query', board: boardId, ids: ['cell-3', 'not-there'] });
  assert.deepEqual([idsOf(byIds), byIds.body.missingIds], [['cell-3'], ['not-there']]);
  const wholeRegion = { x: -1000, y: -1000, width: 100000, height: 10000 };
  const firstPage = await whiteboard(BUILDER_ID, { sub: 'query', board: boardId, region: wholeRegion });
  assert.equal(idsOf(firstPage).length, WHITEBOARD_LIMITS.readPage);
  const secondPage = await whiteboard(BUILDER_ID, { sub: 'query', board: boardId, region: wholeRegion, cursor: ElementPage.parse(firstPage.body).nextCursor });
  assert.equal(secondPage.body.nextCursor, null);
  assert.equal(new Set([...idsOf(firstPage), ...idsOf(secondPage)]).size, gridBoxCount + 1);
  const editedBetweenPages = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'cell-1', fields: { title: 'Cell one' } }] });
  assert.equal(editedBetweenPages.status, 200);
  const staleCursorPage = await whiteboard(BUILDER_ID, { sub: 'query', board: boardId, region: wholeRegion, cursor: ElementPage.parse(firstPage.body).nextCursor });
  assert.equal(staleCursorPage.status, 409);

  const longLine = 'w'.repeat(WHITEBOARD_LIMITS.line);
  const heavyBoxes = Array.from({ length: 40 }, (_, boxIndex) => ({ op: 'add', element: { kind: 'box', id: `heavy-${boxIndex}`, title: `Heavy ${boxIndex}`, lines: Array.from({ length: WHITEBOARD_LIMITS.linesPerBox }, () => ({ text: longLine })), place: { at: { x: 90000 + (boxIndex % 8) * 1000, y: Math.floor(boxIndex / 8) * 1000 } } } }));
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: heavyBoxes })).status, 200);
  const heavyPage = await whiteboard(BUILDER_ID, { sub: 'query', board: boardId, region: { x: 89000, y: -1000, width: 10000, height: 7000 } });
  const heavyElements = z.array(Element).parse(heavyPage.body.elements);
  assert.ok(ElementPage.parse(heavyPage.body).nextCursor);
  assert.ok(heavyElements.length < 40);
  assert.ok(JSON.stringify(heavyElements.map(sparseElement)).length <= WHITEBOARD_LIMITS.readPageChars + 2 * heavyElements.length);

  const twoCriteria = await whiteboard(BUILDER_ID, { sub: 'query', board: boardId, text: 'zebra', ids: ['cell-3'] });
  assert.equal(twoCriteria.status, 400);
});

test('a session deletes a board of its project and is refused a board of another project', async () => {
  const boardId = await newBoard('agent made');
  const refused = await whiteboard(BUILDER_ID, { sub: 'delete', board: boardId });
  assert.equal(refused.status, 403);
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'get', board: boardId })).status, 200);

  const deleted = await whiteboard(PLANNER_ID, { sub: 'delete', board: boardId });
  assert.equal(deleted.status, 200);
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'get', board: boardId })).body.error, 'that board was deleted');
});

async function runPlannerCli(context: test.TestContext, args: string[]): Promise<{ exitCode: number; printed: string }> {
  const { agentBase, backend } = running();
  const printedLines: string[] = [];
  context.mock.method(console, 'log', (line: string) => { printedLines.push(line); });
  const previousAgentUrl = process.env[AGENT_URL_ENV];
  process.env[AGENT_URL_ENV] = `${agentBase}/agent/${PLANNER_ID}?t=${backend.getSession(PLANNER_ID)?.agentToken ?? ''}`;
  try {
    const exitCode = await runAgentApiCli(args);
    return { exitCode, printed: printedLines.join('\n') };
  } finally {
    context.mock.restoreAll();
    if (previousAgentUrl === undefined) delete process.env[AGENT_URL_ENV];
    if (previousAgentUrl !== undefined) process.env[AGENT_URL_ENV] = previousAgentUrl;
  }
}

test('an agent plans steps through the CLI in dependency order and a circular plan keeps every label', async (context) => {
  const boardId = await newBoard('search api');
  const plan = (...args: string[]) => runPlannerCli(context, ['whiteboard', 'plan', ...args]);

  assert.equal((await plan('add', boardId, 'Diff index schema')).exitCode, 0);
  assert.equal((await plan('add', boardId, 'Search endpoint', '--after', 'diff-index-schema')).exitCode, 0);
  assert.equal((await plan('add', boardId, 'Index backfill', '--after', 'diff-index-schema')).exitCode, 0);
  assert.equal((await plan('add', boardId, 'Search box')).exitCode, 0);
  assert.equal((await plan('after', boardId, 'search-box', 'search-endpoint')).exitCode, 0);

  const clash = await plan('add', boardId, 'Search box');
  assert.equal(clash.exitCode, 1);
  assert.match(clash.printed, /already exists/);
  assert.equal((await plan('add', boardId, 'Search box', '--id', 'search-box-2')).exitCode, 0);

  assert.equal((await plan('after', boardId, 'diff-index-schema', 'search-box')).exitCode, 0);
  const circular = await plan('show', boardId);
  assert.equal(circular.exitCode, 0);
  assert.deepEqual(circular.printed.split('\n').slice(1, 6).map((line) => /^\d+[a-z]?\d* /.test(line)), [true, true, true, true, true], circular.printed);
  assert.equal((await plan('after', boardId, 'diff-index-schema')).exitCode, 0);

  assert.match((await plan('after', boardId, 'search-box', 'search-box')).printed, /cannot come after itself/);
  const builderEdit = await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'builder-box', title: 'Builder box', place: { at: { x: 0, y: 900 } } } }] });
  assert.equal(builderEdit.status, 200);
  assert.match((await plan('after', boardId, 'search-box', 'builder-box')).printed, /builder-box is not a plan step/);
  assert.equal((await plan('status', boardId, 'diff-index-schema', 'shipped')).exitCode, 1);
  assert.equal((await plan('status', boardId, 'diff-index-schema', 'landed')).exitCode, 0);
  assert.equal((await plan('status', boardId, 'index-backfill', 'building')).exitCode, 0);

  const shown = await plan('show', 'search', 'api');
  assert.equal(shown.exitCode, 0);
  const planLines = shown.printed.split('\n').slice(1, 6).map((line) => line.replace(/ +/g, ' ').trim());
  assert.deepEqual(planLines, [
    '1a diff-index-schema landed Diff index schema',
    '1b search-box-2 planned Search box',
    '2a index-backfill building Index backfill after 1a',
    '2b search-endpoint planned Search endpoint after 1a',
    '3 search-box planned Search box after 2b',
  ]);
  assert.match(shown.printed, /Builder box/, 'plan commands leave changes others made unread until plan show prints them');

  const removed = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'remove', id: 'search-endpoint' }] });
  assert.equal(removed.status, 200);
  const wiresIntoSearchBox = Object.values((await boardOf(PLANNER_ID, boardId)).board.elements).filter((element) => element.kind === 'wire' && element.to === 'search-box');
  assert.deepEqual(wiresIntoSearchBox, []);
});

test('an agent puts ops from a file, reads the laid-out positions and renders the board to an SVG file, and neither read consumes changes others made', async (context) => {
  const boardId = await newBoard('see it');
  const opsPath = path.join(fixture.tmpDir, 'see-it-ops.json');
  fs.writeFileSync(opsPath, JSON.stringify([
    { op: 'add', element: { kind: 'box', id: 'parse', title: 'Parse <feed>', place: { at: { x: 40, y: 40 } } } },
    { op: 'add', element: { kind: 'box', id: 'save', title: 'Save', place: { at: { x: 350, y: 40 } } } },
    { op: 'add', element: { kind: 'wire', id: 'w1', from: 'parse', to: 'save', label: 'rows' } },
    { op: 'add', element: { kind: 'box', id: 'index', title: 'Index rows', place: { near: { of: 'save', side: 'bottom', gap: 30 } }, change: 'relabeled', was: 'Cache rows' } },
  ]));
  const cli = (...args: string[]) => runPlannerCli(context, ['whiteboard', ...args]);

  assert.equal((await cli('put', boardId, '--file', opsPath)).exitCode, 0);
  const unconnectedEdit = await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'save', fields: { title: 'Save rows' } }] });
  assert.equal(unconnectedEdit.status, 409);
  assert.match(String(unconnectedEdit.body.error), /not connected to board "see it".*run whiteboard connect/);
  await whiteboard(BUILDER_ID, { sub: 'connect', board: boardId });
  await boardOf(BUILDER_ID, boardId);
  const builderEdit = await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'save', fields: { title: 'Save rows' } }] });
  assert.equal(builderEdit.status, 200);
  await whiteboard(BUILDER_ID, { sub: 'disconnect', board: boardId });

  const laidOut = await cli('get', boardId, '--layout');
  assert.equal(laidOut.exitCode, 0);
  const layout = JSON.parse(laidOut.printed) as { elements: { id: string; x: number; width: number }[]; wires: { id: string; points: { x: number }[] }[] };
  const parse = layout.elements.find((element) => element.id === 'parse');
  const save = layout.elements.find((element) => element.id === 'save');
  assert.ok(parse && save && parse.x + parse.width < save.x, laidOut.printed);
  assert.ok((layout.wires.find((wire) => wire.id === 'w1')?.points.length ?? 0) >= 2, laidOut.printed);

  const svgPath = path.join(fixture.tmpDir, 'see-it.svg');
  assert.equal((await cli('render', boardId, '--out', svgPath)).exitCode, 0);
  const svgText = fs.readFileSync(svgPath, 'utf8');
  assert.match(svgText, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svgText, /Parse &lt;feed&gt;/);
  assert.match(svgText, /data-element-id="w1"/);
  assert.match(svgText, /class="wb-element wb-box wb-change-relabeled"/);
  assert.match(svgText, /class="wb-box-was"[^>]*>Cache rows</);
  assert.match(svgText, /renamed, old title struck through/);

  const { changes } = await boardOf(PLANNER_ID, boardId);
  assert.deepEqual(changes.map((change) => change.summary), [`${BUILDER_ID} renamed "Save" to "Save rows"`]);
});

test('an agent attaches media once by content at full fidelity, a box shows it from the served original with ranges, and a put naming an unstored asset or an oversized attach is refused', async (context) => {
  const { default: sharp } = await import('sharp');
  const plannerDir = path.join(fixture.tmpDir, PLANNER_ID);
  const shotBytes = await sharp({ create: { width: 640, height: 320, channels: 3, background: '#c084fc' } }).png().toBuffer();
  fs.writeFileSync(path.join(plannerDir, 'shot.png'), shotBytes);
  fs.writeFileSync(path.join(plannerDir, 'mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="24"><rect width="48" height="24"/></svg>');
  fs.writeFileSync(path.join(plannerDir, 'page.html'), '<!doctype html><html><body><p>hello board</p></body></html>');
  const boardId = await newBoard('pictures');

  const attached = await runPlannerCli(context, ['whiteboard', 'attach', path.join(plannerDir, 'shot.png')]);
  assert.equal(attached.exitCode, 0, attached.printed);
  const { media } = JSON.parse(attached.printed) as { media: { kind: string; asset: string; mime: string; width: number; height: number; alt: string; hasPreview: boolean } };
  assert.deepEqual([media.kind, media.mime, media.width, media.height, media.hasPreview], ['image', 'image/png', 640, 320, false]);
  const again = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'shot.png' });
  assert.equal((again.body.media as { asset: string }).asset, media.asset);

  const put = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'login', title: 'Login', place: { at: { x: 40, y: 40 } }, media: { ...media, alt: 'login screen' } } },
  ] });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const { board } = await boardOf(PLANNER_ID, boardId);
  assert.deepEqual(board.elements.login?.media, { kind: 'image', asset: media.asset, mime: 'image/png', width: 640, height: 320, alt: 'login screen', hasPreview: false, dials: [], sheets: [], link: null, source: { from: 'file', path: path.join(plannerDir, 'shot.png'), sessionId: PLANNER_ID } });
  const assetUrl = (filename: string) => `${running().base}/whiteboards/assets/${filename}`;
  const named = await fetch(assetUrl(`${media.asset}.png/${encodeURIComponent('login caf\u00e9.png')}`));
  assert.deepEqual([named.status, named.headers.get('content-type'), named.headers.get('content-disposition')], [200, 'image/png', `inline; filename="login caf_.png"; filename*=UTF-8''login%20caf%C3%A9.png`]);
  assert.deepEqual(Buffer.from(await named.arrayBuffer()), shotBytes);
  const injected = await fetch(assetUrl(`${media.asset}.png/${encodeURIComponent('a"\r\nSet-Cookie: x.png')}`));
  assert.equal(injected.headers.get('content-disposition'), `inline; filename="aSet-Cookie: x.png"; filename*=UTF-8''aSet-Cookie%3A%20x.png`);
  assert.equal((await fetch(assetUrl(`${media.asset}.png/${encodeURIComponent('/..')}`))).status, 404);
  assert.equal((await fetch(assetUrl(`${'0'.repeat(64)}.png/shot.png`))).status, 404);
  const served = await fetch(assetUrl(`${media.asset}.png`));
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'image/png');
  assert.equal(served.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), shotBytes);
  const ranged = await fetch(assetUrl(`${media.asset}.png`), { headers: { range: 'bytes=0-7' } });
  assert.equal(ranged.status, 206);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), shotBytes.subarray(0, 8));
  assert.equal((await fetch(assetUrl(`${media.asset}.webp`))).status, 404);
  assert.equal((await fetch(assetUrl(`${media.asset}.preview.webp`))).status, 404);
  assert.equal((await fetch(assetUrl(`${'0'.repeat(64)}.png`))).status, 404);
  const exportUrl = (board: string, filename: string) => `${running().base}/whiteboards/pictures/${board}/${filename}`;
  const exportedPng = await fetch(exportUrl(boardId, 'picture.png'));
  assert.deepEqual([exportedPng.status, exportedPng.headers.get('content-type'), exportedPng.headers.get('content-disposition')], [200, 'image/png', 'attachment']);
  const exportedSize = await sharp(Buffer.from(await exportedPng.arrayBuffer())).metadata();
  const exportedSvg = await fetch(exportUrl(boardId, 'picture.svg'));
  assert.equal(exportedSvg.headers.get('content-type'), 'image/svg+xml');
  const exportedMarkup = await exportedSvg.text();
  assert.match(exportedMarkup, /data:image\/png;base64,/);
  const drawnWidth = Number(/ width="([0-9.]+)"/.exec(exportedMarkup)?.[1]);
  assert.equal(exportedSize.width, Math.round(drawnWidth * 2));
  assert.equal((await fetch(exportUrl(boardId, 'picture.gif'))).status, 404);
  assert.equal((await fetch(exportUrl('no-such-board', 'picture.png'))).status, 404);
  const pasted = await fetch(`${running().base}/whiteboards/assets`, { method: 'POST', body: shotBytes, headers: { 'content-type': 'image/png', 'x-glimmervoid-upload-name': 'shot.png' } });
  assert.deepEqual(await pasted.json(), { ok: true, media: { ...media, source: { from: 'upload', name: 'shot.png' } } });
  const crossSite = await fetch(`${running().base}/whiteboards/assets`, { method: 'POST', body: shotBytes, headers: { 'content-type': 'text/plain', origin: 'https://evil.example', 'x-glimmervoid-upload-name': 'shot.png' } });
  assert.equal(crossSite.status, 403);

  const svg = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'mark.svg' });
  assert.equal(svg.status, 200, JSON.stringify(svg.body));
  const svgMedia = svg.body.media as { kind: string; asset: string; mime: string; width: number; height: number };
  assert.deepEqual([svgMedia.kind, svgMedia.mime, svgMedia.width, svgMedia.height], ['image', 'image/svg+xml', 48, 24]);
  const servedSvg = await fetch(assetUrl(`${svgMedia.asset}.svg`));
  assert.equal(servedSvg.headers.get('content-type'), 'image/svg+xml');
  assert.equal(servedSvg.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  const page = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'page.html' });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const pageMedia = page.body.media as { kind: string; asset: string; mime: string; hasPreview: boolean };
  assert.deepEqual([pageMedia.kind, pageMedia.mime, pageMedia.hasPreview], ['page', 'text/html', false]);
  const servedPage = await fetch(assetUrl(`${pageMedia.asset}.html`));
  assert.equal(servedPage.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(String(servedPage.headers.get('content-security-policy')), /^sandbox allow-scripts/);
  const servedPageMarkup = await servedPage.text();
  const [servedDoctype, , servedPageBody] = servedPageMarkup.split(/((?:<style>.*?<\/style>|<script>.*?<\/script>)+)/);
  assert.deepEqual([servedDoctype, `${servedDoctype}${servedPageBody}`], ['<!doctype html>', '<!doctype html><html><body><p>hello board</p></body></html>'], 'a page is served with the base style, params bridge and input reporter right after its doctype, ahead of every style and script of the page');
  assert.ok(servedPageMarkup.includes(`postMessage("${BOARD_PAGE_ESCAPE_MESSAGE}"`));
  assert.ok(servedPageMarkup.includes(`type:"${BOARD_PAGE_ARROW_MESSAGE}"`), 'the input reporter relays arrows the page leaves alone, so the viewer can walk wires from inside a page');
  assert.ok(servedPageMarkup.includes(`"${BOARD_PAGE_GESTURE_MESSAGE}"`), 'the input reporter relays pinch, pan, wheel and double tap to the dashboard');
  assert.ok(servedPageMarkup.includes(BOARD_PAGE_PARAMS_MESSAGE));
  assert.equal(servedPage.headers.get('cache-control'), 'no-store');
  assert.equal(servedPage.headers.get('content-length'), String(Buffer.byteLength(servedPageMarkup)));
  const dialManifest = [{ id: 'speed', label: 'Speed', kind: 'range', min: 0, max: 10, default: 4 }, { id: 'mode', label: 'Mode', kind: 'choice', options: ['calm', 'busy'], default: 'calm' }];
  fs.writeFileSync(path.join(plannerDir, 'dials.html'), `<!doctype html><script type="application/glimmervoid-params">${JSON.stringify(dialManifest)}</script><p>tuned</p>`);
  const dialed = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'dials.html' });
  assert.equal(dialed.status, 200, JSON.stringify(dialed.body));
  const dialedMedia = dialed.body.media as { asset: string; dials: unknown[] };
  assert.deepEqual(dialedMedia.dials, [{ ...dialManifest[0], step: 1 }, dialManifest[1]]);
  const tuned = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'tuned', title: 'Tuned', place: { at: { x: 400, y: 40 } }, media: dialedMedia, params: { speed: 7 } } }] });
  assert.equal(tuned.status, 200, JSON.stringify(tuned.body));
  const mistuned = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'tuned', fields: { params: { speed: 11 } } }] });
  assert.match(String(mistuned.body.error), /box tuned sets dial speed to 11, which does not suit a range dial/);
  const forged = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'forged', title: 'Forged', place: { at: { x: 700, y: 40 } }, media: { ...dialedMedia, dials: [] }, params: {} } }] });
  assert.match(String(forged.body.error), /attach stored it as/, 'a put cannot swap the dials attach read from the page');
  fs.writeFileSync(path.join(plannerDir, 'bad-dials.html'), `<!doctype html><script type="application/glimmervoid-params">[{"id":"hue","label":"Hue","kind":"range","min":5,"max":1,"default":3}]</script>`);
  const badDials = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'bad-dials.html' });
  assert.equal(badDials.status, 422);
  assert.match(String(badDials.body.error), /dial hue: a range dial needs min below max/);
  const longPrelude = `<?xml version="1.0"?>\n<!-- generated --><!-- ${'license '.repeat(10_000)}--!><!DOCTYPE html>`;
  fs.writeFileSync(path.join(plannerDir, 'long-prelude.html'), `${longPrelude}<html><body><p>standards mode</p></body></html>`);
  const longPreludePage = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'long-prelude.html' });
  assert.equal(longPreludePage.status, 200, JSON.stringify(longPreludePage.body));
  const longPreludeAsset = (longPreludePage.body.media as { asset: string }).asset;
  const longPreludeServed = await (await fetch(assetUrl(`${longPreludeAsset}.html`))).text();
  assert.ok(longPreludeServed.startsWith(`${longPrelude}<style>`), 'a doctype behind an XML declaration and a comment that is longer than one read and closed the lenient way still comes before the injected style and scripts, so the page keeps its rendering mode');
  assert.equal((await (await fetch(assetUrl(`${svgMedia.asset}.svg`))).text()).includes(BOARD_PAGE_ESCAPE_MESSAGE), false);
  const abstractText = '# Abstract\n\n<b>kept as text</b>\n';
  fs.writeFileSync(path.join(plannerDir, 'abstract.md'), abstractText);
  const doc = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'abstract.md' });
  assert.equal(doc.status, 200, JSON.stringify(doc.body));
  const docMedia = doc.body.media as { kind: string; asset: string; mime: string; width: number; height: number; hasPreview: boolean };
  assert.deepEqual([docMedia.kind, docMedia.mime, docMedia.width, docMedia.height, docMedia.hasPreview], ['doc', 'text/markdown', 800, 1000, false]);
  const servedDoc = await fetch(assetUrl(`${docMedia.asset}.md`));
  assert.deepEqual([servedDoc.headers.get('content-type'), servedDoc.headers.get('content-security-policy'), await servedDoc.text()], ['text/markdown; charset=utf-8', "default-src 'none'; sandbox", abstractText]);
  const screenplayText = 'INT. PLANNING ROOM - DAY\n\nPLANNER\nShip it.\n';
  fs.writeFileSync(path.join(plannerDir, 'pilot.fountain'), screenplayText);
  const screenplayMedia = (await whiteboard(PLANNER_ID, { sub: 'attach', path: 'pilot.fountain' })).body.media as { kind: string; asset: string; mime: string };
  const servedScreenplay = await fetch(assetUrl(`${screenplayMedia.asset}.fountain`));
  assert.deepEqual([screenplayMedia.kind, screenplayMedia.mime, servedScreenplay.headers.get('content-type'), await servedScreenplay.text()], ['doc', 'text/x-fountain', 'text/x-fountain; charset=utf-8', screenplayText], 'a screenplay is a document that keeps its own type, so the board lays it out as a script');
  const editedOnBoard = await fetch(`${running().base}/whiteboards/assets`, { method: 'POST', body: `${abstractText}\nedited on the board\n`, headers: { 'content-type': 'text/markdown', 'x-glimmervoid-upload-name': 'abstract.md.md' } });
  const editedDocMedia = (await editedOnBoard.json() as { media: { kind: string; asset: string } }).media;
  assert.equal(editedDocMedia.kind, 'doc', 'the text the dashboard saves from the document view is stored as a document');
  assert.equal((await whiteboard(BUILDER_ID, { sub: 'connect', board: boardId })).status, 200);
  const docPut = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'abstract', title: 'abstract.md', place: { at: { x: 40, y: 900 } }, media: { ...docMedia, alt: 'abstract.md' } } },
    { op: 'set', id: 'abstract', fields: { media: { ...editedDocMedia, alt: 'abstract.md' } } },
  ] });
  assert.equal(docPut.status, 200, JSON.stringify(docPut.body));
  const savedDocText = `${abstractText}\nedited on the board\n`;
  const docRead = await whiteboard(PLANNER_ID, { sub: 'doc', board: boardId, box: 'abstract' });
  assert.deepEqual([docRead.status, docRead.body], [200, { ok: true, box: 'abstract', text: savedDocText }], 'an agent reads the text the box shows now, not the text it attached');
  const docPictureMarkup = await (await fetch(exportUrl(boardId, 'picture.svg'))).text();
  const textCards = [...docPictureMarkup.matchAll(/data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/g)].map((match) => Buffer.from(match[1] ?? '', 'base64').toString('utf8'));
  assert.ok(textCards.some((card) => card.includes('# Abstract') && card.includes('&lt;b&gt;kept as text&lt;/b&gt;')), 'a board picture draws the first lines of a document card as escaped text, not a placeholder');
  const notADoc = await whiteboard(PLANNER_ID, { sub: 'doc', board: boardId, box: 'login' });
  assert.deepEqual([notADoc.status, notADoc.body.error], [400, 'login on board "pictures" holds no document or sheet; whiteboard doc reads a box whose media kind is doc or sheet']);
  const docWrites: string[] = [];
  context.mock.method(process.stdout, 'write', (chunk: string) => { docWrites.push(chunk); return true; });
  const docPrinted = await runPlannerCli(context, ['whiteboard', 'doc', boardId, 'abstract']);
  assert.deepEqual([docPrinted.exitCode, docPrinted.printed, docWrites], [0, '', [savedDocText]], 'the CLI prints the document text itself, byte for byte, with no JSON around it');
  assert.deepEqual((await boardOf(BUILDER_ID, boardId)).changes.map((change) => change.summary), [
    `${PLANNER_ID} added box "abstract.md"; ${PLANNER_ID} edited the document in "abstract.md" (read it with whiteboard doc)`,
  ], 'a session following the board is told the document changed and how to read it');
  fs.writeFileSync(path.join(plannerDir, 'big.md'), '#'.repeat(256 * 1024 + 1));
  const bigDoc = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'big.md' });
  assert.deepEqual([bigDoc.status, bigDoc.body.error], [413, 'big.md is larger than the 256 KiB a board document takes']);
  fs.writeFileSync(path.join(plannerDir, 'binary.md'), Buffer.from([0x23, 0x20, 0x00, 0x41]));
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'attach', path: 'binary.md' })).status, 415, 'a .md name does not make bytes that are not text a document');
  fs.writeFileSync(path.join(plannerDir, 'latin1.md'), Buffer.from('# Caf\xe9\n', 'latin1'));
  const latin1Doc = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'latin1.md' });
  assert.deepEqual([latin1Doc.status, latin1Doc.body.error], [415, 'latin1.md is not UTF-8 text; a board document is UTF-8 Markdown or Fountain']);
  const ffmpegPath = resolveFfmpegPath();
  assert.ok(ffmpegPath, 'ffmpeg-static is installed');
  await execFileAsync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=2400x1200:rate=5:duration=1', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-y', path.join(plannerDir, 'clip.webm')]);
  const video = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'clip.webm' });
  assert.equal(video.status, 200, JSON.stringify(video.body));
  const videoMedia = video.body.media as { kind: string; asset: string; mime: string; width: number; height: number; hasPreview: boolean };
  assert.deepEqual([videoMedia.kind, videoMedia.mime, videoMedia.width, videoMedia.height, videoMedia.hasPreview], ['video', 'video/webm', 1024, 512, true]);
  const poster = await fetch(assetUrl(`${videoMedia.asset}.preview.webp`));
  assert.equal(poster.headers.get('content-type'), 'image/webp');
  assert.equal((await sharp(Buffer.from(await poster.arrayBuffer())).metadata()).width, 1024);
  assert.equal((await fetch(assetUrl(`${videoMedia.asset}.webm`))).headers.get('content-type'), 'video/webm');
  const videoAgain = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'clip.webm' });
  assert.deepEqual(videoAgain.body.media, videoMedia);
  assert.equal((await fetch(assetUrl(`${videoMedia.asset}.preview.webp`))).status, 200);
  fs.copyFileSync(path.join(plannerDir, 'mark.svg'), path.join(plannerDir, 'mark-as-page.html'));
  const svgAsPage = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'mark-as-page.html' });
  assert.deepEqual({ ...(svgAsPage.body.media as object), source: null }, { ...(svg.body.media as object), source: null });
  assert.deepEqual(fs.readdirSync(path.join(glimmervoidStatePath('whiteboards'), 'assets')).sort(), [`${media.asset}.png`, `${svgMedia.asset}.svg`, `${pageMedia.asset}.html`, `${longPreludeAsset}.html`, `${dialedMedia.asset}.html`, `${docMedia.asset}.md`, `${editedDocMedia.asset}.md`, `${screenplayMedia.asset}.fountain`, `${videoMedia.asset}.webm`, `${videoMedia.asset}.preview.webp`].sort());

  const unstored = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'login', fields: { media: { ...media, asset: 'f'.repeat(64) } } }] });
  assert.equal(unstored.status, 400);
  assert.match(String(unstored.body.error), /no whiteboard attach stored/);
  const mislabeled = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'login', fields: { media: { ...media, mime: 'image/webp' } } }] });
  assert.equal(mislabeled.status, 400);
  assert.match(String(mislabeled.body.error), /but attach stored it as/);
  await sharp({ create: { width: 16400, height: 4, channels: 3, background: '#000000' } }).png().toFile(path.join(plannerDir, 'strip.png'));
  const overEdge = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'strip.png' });
  assert.equal(overEdge.status, 413);
  assert.match(String(overEdge.body.error), /at most 16384 on each edge/);
  fs.writeFileSync(path.join(plannerDir, 'notes.txt'), 'plain words');
  const plainText = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'notes.txt' });
  assert.equal(plainText.status, 415);
  fs.writeFileSync(path.join(plannerDir, 'photo.avif'), Buffer.concat([Buffer.from([0, 0, 0, 28]), Buffer.from('ftypavif', 'latin1'), Buffer.alloc(64)]));
  fs.writeFileSync(path.join(plannerDir, 'photo.heif'), Buffer.concat([Buffer.from([0, 0, 0, 28]), Buffer.from('ftypmif2', 'latin1'), Buffer.alloc(64)]));
  fs.writeFileSync(path.join(plannerDir, 'photo-avc.heif'), Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypMiHE', 'latin1'), Buffer.alloc(4), Buffer.from('mif1', 'latin1'), Buffer.alloc(64)]));
  for (const imageInVideoContainer of ['photo.avif', 'photo.heif', 'photo-avc.heif']) {
    assert.equal((await whiteboard(PLANNER_ID, { sub: 'attach', path: imageInVideoContainer })).status, 415, imageInVideoContainer);
  }
  fs.writeFileSync(path.join(plannerDir, 'broken.mp4'), Buffer.concat([Buffer.from([0, 0, 0, 28]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(64)]));
  fs.writeFileSync(path.join(plannerDir, 'phone.m4v'), Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4VP', 'latin1'), Buffer.alloc(4), Buffer.from('isom', 'latin1'), Buffer.alloc(64)]));
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'attach', path: 'phone.m4v' })).status, 200);
  const unpostered = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'broken.mp4' });
  assert.equal(unpostered.status, 200, JSON.stringify(unpostered.body));
  const unposteredMedia = unpostered.body.media as { kind: string; width: number; height: number; hasPreview: boolean };
  assert.deepEqual([unposteredMedia.kind, unposteredMedia.width, unposteredMedia.height, unposteredMedia.hasPreview], ['video', 1280, 720, false]);
  const posterDropped = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'clip-without-poster', title: 'Clip', place: { at: { x: 40, y: 40 } }, media: { ...videoMedia, hasPreview: false } } },
  ] });
  assert.equal(posterDropped.status, 400, JSON.stringify(posterDropped.body));
  await sharp({ create: { width: 2000, height: 400, channels: 3, background: '#38bdf8' } }).png().toFile(path.join(plannerDir, 'wide.png'));
  const wide = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'wide.png' });
  const wideMedia = wide.body.media as { hasPreview: boolean };
  assert.equal(wideMedia.hasPreview, true);
  const previewDropped = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'wide-without-preview', title: 'Wide', place: { at: { x: 40, y: 40 } }, media: { ...wideMedia, hasPreview: false } } },
  ] });
  assert.equal(previewDropped.status, 400, JSON.stringify(previewDropped.body));
  assert.match(String(previewDropped.body.error), /but attach stored it as/);
  const wholeJpeg = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#a3e635' } }).jpeg().toBuffer();
  fs.writeFileSync(path.join(plannerDir, 'cut.jpg'), wholeJpeg.subarray(0, wholeJpeg.length >> 1));
  const cutPhoto = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'cut.jpg' });
  assert.equal(cutPhoto.status, 200, JSON.stringify(cutPhoto.body));
  assert.equal((cutPhoto.body.media as { hasPreview: boolean }).hasPreview, false);
  const hugePath = path.join(plannerDir, 'huge.png');
  fs.closeSync(fs.openSync(hugePath, 'w'));
  fs.truncateSync(hugePath, 201 * 1024 * 1024);
  const huge = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'huge.png' });
  assert.equal(huge.status, 413);
  assert.match(String(huge.body.error), /huge\.png is larger than the 200 MB/);
});

test('a board picture draws an HTML page card as the page looks, scripts run, instead of a placeholder', async (context) => {
  const installedBrowsers = headlessBrowserPathsFor({ platform: process.platform, env: process.env, homeDir: os.homedir() }).filter((browserPath) => fs.existsSync(browserPath));
  if (installedBrowsers.length === 0) {
    context.skip('no Chromium browser is installed on this machine');
    return;
  }
  const { default: sharp } = await import('sharp');
  const plannerDir = path.join(fixture.tmpDir, PLANNER_ID);
  fs.writeFileSync(path.join(plannerDir, 'drawn.html'), '<!doctype html><html><body style="margin:0;height:100vh;background:#f00"><script type="module">document.body.style.background = "#00ff00";</script></body></html>');
  const page = await whiteboard(PLANNER_ID, { sub: 'attach', path: 'drawn.html' });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const boardId = await newBoard('drawn page');
  const put = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'drawn', title: 'Drawn page', place: { at: { x: 40, y: 40 } }, media: { ...(page.body.media as Record<string, unknown>), alt: 'drawn page' } } },
  ] });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const pictureMarkup = await (await fetch(`${running().base}/whiteboards/pictures/${boardId}/picture.svg`)).text();
  const embeddedPngs = [...pictureMarkup.matchAll(/data:image\/png;base64,([A-Za-z0-9+/=]+)/g)].map((match) => Buffer.from(match[1] ?? '', 'base64'));
  assert.equal(embeddedPngs.length, 1, 'the page card is drawn from a picture of the page, not a placeholder rect');
  const { data: centerPixel } = await sharp(embeddedPngs[0]).extract({ left: 100, top: 100, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  const [red = 0, green = 0, blue = 0] = centerPixel;
  assert.ok(green > 200 && red < 40 && blue < 40, `the picture shows the page after its module script ran, green not red or the board backdrop: ${[red, green, blue].join(',')}`);
});

test('a board file carries its board id, so importing it overwrites that board in place like a saved game, a file of a board not here opens as that board, copies number plainly, and a damaged file is refused whole', async (context) => {
  const { default: sharp } = await import('sharp');
  const shareDir = path.join(fixture.tmpDir, PLANNER_ID, 'share');
  fs.mkdirSync(shareDir);
  fs.writeFileSync(path.join(shareDir, 'flow.png'), await sharp({ create: { width: 64, height: 32, channels: 3, background: '#7cb4f2' } }).png().toBuffer());
  fs.writeFileSync(path.join(shareDir, 'flow.html'), '<!doctype html><script src="app.js"></script><p>flow</p>');
  fs.writeFileSync(path.join(shareDir, 'app.js'), 'document.body.dataset.ready = "yes";');
  const boardId = await newBoard('Shared flow');
  const picture = (await whiteboard(PLANNER_ID, { sub: 'attach', path: 'share/flow.png' })).body.media as BoxMedia;
  const page = (await whiteboard(PLANNER_ID, { sub: 'attach', path: 'share/flow.html' })).body.media as BoxMedia;
  for (const sameBytesName of ['parts.md', 'parts.csv']) fs.writeFileSync(path.join(shareDir, sameBytesName), 'name,qty\nbolt,4\n');
  const partsDoc = (await whiteboard(PLANNER_ID, { sub: 'attach', path: 'share/parts.md' })).body.media as BoxMedia;
  const partsSheet = (await whiteboard(PLANNER_ID, { sub: 'attach', path: 'share/parts.csv' })).body.media as BoxMedia;
  assert.deepEqual([partsDoc.kind, partsSheet.kind, partsDoc.asset], ['doc', 'sheet', partsSheet.asset]);
  const put = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'board', caption: 'how a login flows', legend: [{ tone: 'fail', label: 'refused' }] },
    { op: 'add', element: { kind: 'box', id: 'shot', title: 'Login', place: { at: { x: 40, y: 40 } }, media: { ...picture, alt: 'login screen' }, refs: ['server/auth.ts#L12'] } },
    { op: 'add', element: { kind: 'box', id: 'demo', title: 'Demo', place: { at: { x: 400, y: 40 } }, media: page } },
    { op: 'add', element: { kind: 'box', id: 'parts-doc', title: 'Parts notes', place: { at: { x: 40, y: 800 } }, media: partsDoc } },
    { op: 'add', element: { kind: 'box', id: 'parts-sheet', title: 'Parts', place: { at: { x: 400, y: 800 } }, media: partsSheet } },
    { op: 'add', element: { kind: 'box', id: 'why', shape: 'note', title: 'Check the refusal', place: { at: { x: 40, y: 400 } } } },
    { op: 'add', element: { kind: 'wire', id: 'shot-demo', from: 'shot', to: 'demo', tone: 'fail' } },
    { op: 'add', element: { kind: 'frame', id: 'flow', title: 'Flow', contains: ['shot', 'demo'] } },
  ] });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const grown = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'later', title: 'Later', place: { at: { x: 800, y: 40 } } } },
    { op: 'add', element: { kind: 'wire', id: '1', from: 'demo', to: 'later' } },
    { op: 'set', id: 'flow', fields: { contains: ['shot', 'demo', 'later'] } },
  ] });
  assert.equal(grown.status, 200, JSON.stringify(grown.body));
  const original = await boardOf(PLANNER_ID, boardId);

  const outPath = path.join(fixture.tmpDir, 'flow.glimmerboard');
  const exported = await runPlannerCli(context, ['whiteboard', 'export', boardId, '--out', outPath]);
  assert.equal(exported.exitCode, 0, exported.printed);
  const fileText = zlib.gunzipSync(fs.readFileSync(outPath)).toString('utf8');
  for (const machineDetail of [fixture.tmpDir, '"sessionId"', '"codeSessionId"']) assert.equal(fileText.includes(machineDetail), false, `the board file carries no ${machineDetail}`);

  const parsedFile = JSON.parse(fileText) as { board: { id: string; title: string; elements: Record<string, Record<string, unknown>> }; assets: Record<string, { name: string; bytes: string; members: Record<string, string> }> };
  assert.equal(parsedFile.board.id, boardId, 'the board file names its board');
  const gzippedFile = (file: unknown) => zlib.gzipSync(JSON.stringify(file));
  const importFile = async (name: string, bytes: Buffer) => {
    fs.writeFileSync(path.join(fixture.tmpDir, PLANNER_ID, name), bytes);
    return whiteboard(PLANNER_ID, { sub: 'import', path: name });
  };
  const boardCount = async () => ((await whiteboard(PLANNER_ID, { sub: 'list', all: true })).body.boards as unknown[]).length;
  const boardsBeforeImports = await boardCount();

  const friendEdit = structuredClone(parsedFile);
  friendEdit.board.title = 'Shared flow, reviewed';
  const friendNote = friendEdit.board.elements.why;
  assert.ok(friendNote);
  friendNote.title = 'Refusal checked';
  delete friendEdit.board.elements.later;
  delete friendEdit.board.elements['1'];
  const friendFrame = friendEdit.board.elements.flow;
  assert.ok(friendFrame);
  friendFrame.contains = ['shot', 'demo'];
  const { shot: friendShot, ...elementsBelowShot } = friendEdit.board.elements;
  assert.ok(friendShot);
  friendEdit.board.elements = { ...elementsBelowShot, shot: friendShot };
  const friendPath = path.join(fixture.tmpDir, PLANNER_ID, 'friend.glimmerboard');
  fs.writeFileSync(friendPath, gzippedFile(friendEdit));
  const imported = await runPlannerCli(context, ['whiteboard', 'import', friendPath]);
  assert.equal(imported.exitCode, 0, imported.printed);
  const overwritten = (JSON.parse(imported.printed) as { board: { id: string; title: string } }).board;
  assert.deepEqual([overwritten.id, overwritten.title], [boardId, 'Shared flow, reviewed'], 'a file of a board already here overwrites it under the file title');
  const afterFriend = await boardOf(PLANNER_ID, boardId);
  assert.deepEqual(Object.keys(afterFriend.board.elements).sort(), ['demo', 'flow', 'parts-doc', 'parts-sheet', 'shot', 'shot-demo', 'why']);
  assert.equal(afterFriend.board.elements.why?.title, 'Refusal checked');
  const boxIdsBottomUp = (elements: Record<string, Record<string, unknown>>) => Object.values(elements).filter((element) => element.kind === 'box').map((element) => element.id);
  assert.deepEqual(boxIdsBottomUp(afterFriend.board.elements), boxIdsBottomUp(friendEdit.board.elements), 'the board comes back stacked as the file has it, with the friend\'s Login card brought to the front');
  assert.deepEqual(afterFriend.board.elements.shot, original.board.elements.shot, 'an element the file did not change stays as it was');
  assert.ok(Number(afterFriend.board.version) > Number(original.board.version), 'the overwrite is a put, so sessions reading the board see it');
  assert.equal(await boardCount(), boardsBeforeImports, 'importing a board already here adds no board');

  const elsewhere = { ...structuredClone(friendEdit), board: { ...structuredClone(friendEdit.board), id: crypto.randomUUID() } };
  const elsewhereDemo = elsewhere.board.elements.demo;
  assert.ok(elsewhereDemo);
  elsewhereDemo.feeds = ['sessions'];
  const opened = await importFile('elsewhere.glimmerboard', gzippedFile(elsewhere));
  assert.deepEqual((await boardOf(PLANNER_ID, elsewhere.board.id)).board.elements.demo?.feeds, [], 'an imported page never brings the session feed with it, since its frame can reach the network');
  assert.deepEqual([(opened.body.board as { id: string }).id, (opened.body.board as { title: string }).title], [elsewhere.board.id, 'Shared flow, reviewed (2)'], 'a board not here opens under the file id, numbered beside a clashing title');
  const reopened = await importFile('elsewhere.glimmerboard', gzippedFile(elsewhere));
  assert.deepEqual([(reopened.body.board as { id: string }).id, (reopened.body.board as { title: string }).title], [elsewhere.board.id, 'Shared flow, reviewed (2)'], 'importing the same file again changes no name');
  const numbered = { ...structuredClone(elsewhere), board: { ...structuredClone(elsewhere.board), id: crypto.randomUUID(), title: 'Shared flow, reviewed (2)' } };
  const third = await importFile('numbered.glimmerboard', gzippedFile(numbered));
  assert.equal((third.body.board as { title: string }).title, 'Shared flow, reviewed (3)', 'a copy number counts on, never stacks');

  const caseFile = structuredClone(parsedFile);
  const casePage = caseFile.assets[boardMediaOriginalFilename(page)];
  assert.ok(casePage);
  const asBase64 = (text: string) => Buffer.from(text).toString('base64');
  casePage.members = { 'App.js': asBase64('upper'), 'app.js': asBase64('lower'), lib: asBase64('file'), 'lib/x.js': asBase64('nested') };
  caseFile.board.id = crypto.randomUUID();
  const caseImport = await importFile('case.glimmerboard', gzippedFile(caseFile));
  assert.equal(caseImport.status, 200, JSON.stringify(caseImport.body));
  const caseBoard = await boardOf(PLANNER_ID, caseFile.board.id);
  const casePageAsset = (caseBoard.board.elements.demo?.media as BoxMedia | undefined)?.asset ?? '';
  const openedPage = await fetch(`${running().base}/frames/open/whiteboards/pages/${casePageAsset}/index.html`, { redirect: 'manual' });
  const casePageBase = `${running().base}${String(openedPage.headers.get('location')).replace(/index\.html$/, '')}`;
  const servedMembers = await Promise.all(['App.js', 'app.js', 'lib', 'lib/x.js'].map(async (memberPath) => (await fetch(`${casePageBase}${memberPath}`)).text()));
  assert.deepEqual(servedMembers, ['upper', 'lower', 'file', 'nested'], 'page files whose names differ only in case, or nest under a file name, each serve their own bytes');

  const downloaded = await fetch(`${running().base}/whiteboards/files/${boardId}/board.glimmerboard`);
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get('content-disposition'), 'attachment');
  const uploaded = await fetch(`${running().base}/whiteboards/files`, { method: 'POST', body: Buffer.from(await downloaded.arrayBuffer()), headers: { 'content-type': 'application/gzip' } });
  const uploadReply = await uploaded.json() as { ok: boolean; board: { id: string; title: string } };
  assert.deepEqual([uploaded.status, uploadReply.ok, uploadReply.board.id, uploadReply.board.title], [200, true, boardId, 'Shared flow, reviewed'], 'the dashboard imports what it downloads, over the same board');
  const crossSite = await fetch(`${running().base}/whiteboards/files`, { method: 'POST', body: Buffer.from(fileText), headers: { origin: 'https://elsewhere.example' } });
  assert.equal(crossSite.status, 403);

  const boardCountBefore = await boardCount();
  const escapingPage = structuredClone(parsedFile);
  const pageAsset = escapingPage.assets[boardMediaOriginalFilename(page)];
  assert.ok(pageAsset);
  pageAsset.members = { '../escaped.js': pageAsset.members['app.js'] ?? '' };
  const damagedFiles = [
    { name: 'not-gzip.glimmerboard', bytes: Buffer.from(fileText), error: /not a Glimmervoid board file/ },
    { name: 'escaping.glimmerboard', bytes: zlib.gzipSync(JSON.stringify(escapingPage)), error: /page file path is relative/ },
    { name: 'future.glimmerboard', bytes: zlib.gzipSync(JSON.stringify({ ...parsedFile, version: BOARD_FILE_VERSION + 1 })), error: /another Glimmervoid version/ },
    { name: 'truncated.glimmerboard', bytes: fs.readFileSync(outPath).subarray(0, 200), error: /not a Glimmervoid board file/ },
  ];
  for (const damaged of damagedFiles) {
    fs.writeFileSync(path.join(fixture.tmpDir, PLANNER_ID, damaged.name), damaged.bytes);
    const refused = await whiteboard(PLANNER_ID, { sub: 'import', path: damaged.name });
    assert.match(String(refused.body.error), damaged.error, damaged.name);
  }
  assert.equal(fs.existsSync(path.join(fixture.tmpDir, PLANNER_ID, 'escaped.js')), false);
  assert.equal(((await whiteboard(PLANNER_ID, { sub: 'list', all: true })).body.boards as unknown[]).length, boardCountBefore, 'a refused import leaves no board behind');
  const { id: _exportedBoardId, ...releasedBoard } = structuredClone(parsedFile.board);
  delete releasedBoard.elements['parts-sheet'];
  const releasedAssets = Object.fromEntries(Object.entries(parsedFile.assets).filter(([filename]) => !filename.endsWith('.csv')).map(([filename, asset]) => [filename.split('.')[0], asset]));
  const versionTwoFile = { ...structuredClone(parsedFile), version: 2, board: releasedBoard, assets: releasedAssets };
  fs.writeFileSync(path.join(fixture.tmpDir, PLANNER_ID, 'released.glimmerboard'), zlib.gzipSync(JSON.stringify(versionTwoFile)));
  const versionTwoImport = await whiteboard(PLANNER_ID, { sub: 'import', path: 'released.glimmerboard' });
  assert.equal(versionTwoImport.status, 200, JSON.stringify(versionTwoImport.body));
  const versionTwoCopy = await boardOf(PLANNER_ID, (versionTwoImport.body.board as { id: string }).id);
  const { 'parts-sheet': _sheetBox, ...originalWithoutSheet } = original.board.elements;
  const withoutSource = (elements: Record<string, Record<string, unknown>>) => Object.fromEntries(Object.entries(elements).map(([id, element]) => [id, element.media ? { ...element, media: { ...element.media as object, source: null } } : element]));
  assert.deepEqual(withoutSource(versionTwoCopy.board.elements), withoutSource(originalWithoutSheet), 'a version 2 file, its files keyed by asset id alone, still imports');

  const exportCopy = path.join(glimmervoidStatePath('whiteboards'), 'exports', `${boardId}.glimmerboard`);
  assert.equal(fs.existsSync(exportCopy), true);
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'delete', board: boardId })).status, 200);
  await waitFor(() => !fs.existsSync(exportCopy), 'a deleted board leaves no board file of it behind');
});

test('a board file overwrites its board even when the board is not loaded yet after a restart, brings back a board deleted this run, and a version 1 file with no board id opens as a new board', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'board-file-restart-'));
  const beforeRestart = openWhiteboardWiring({ boardsRoot });
  const boardId = ((await beforeRestart.handleOperator.create('Saved game')) as { summary: { id: string } }).summary.id;
  const box = (id: string, title: string) => ({ op: 'add', element: { kind: 'box', id, title, place: { at: { x: 40, y: 40 } } } });
  assert.equal((await beforeRestart.handleOperator.put(boardId, z.array(Op).parse([box('a', 'alpha'), box('b', 'beta')]))).ok, true);
  const exported = await beforeRestart.handleOperator.exportFile(boardId);
  assert.ok(exported.ok);
  const savedGame = JSON.parse(zlib.gunzipSync(exported.bytes).toString('utf8')) as { version: number; board: { id?: string; elements: Record<string, { title: string }> } };
  const friendEdit = structuredClone(savedGame);
  const friendBox = friendEdit.board.elements.a;
  assert.ok(friendBox);
  friendBox.title = 'alpha, edited';
  delete friendEdit.board.elements.b;

  const afterRestart = await restartWhiteboardWiring(beforeRestart, { boardsRoot });
  const overwritten = await afterRestart.handleOperator.importFile(zlib.gzipSync(JSON.stringify(friendEdit)));
  assert.equal(overwritten.status, 200, JSON.stringify(overwritten.body));
  const elementTitles = async (wiring: typeof afterRestart, id: string) => [...((await wiring.handleOperator.get(id)).board?.elements.values() ?? [])].map((element) => [element.id, 'title' in element ? element.title : null]);
  const replyOf = (reply: { body: unknown }) => reply.body as { board?: { id: string }; error?: string };
  assert.deepEqual(await elementTitles(afterRestart, boardId), [['a', 'alpha, edited']]);

  assert.equal((await afterRestart.handleOperator.remove(boardId)).ok, true);
  const restored = await afterRestart.handleOperator.importFile(exported.bytes);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(await elementTitles(afterRestart, boardId), [['a', 'alpha'], ['b', 'beta']], 'a board deleted this run comes back usable from its file');

  const firstVersionFile = { ...structuredClone(savedGame), version: 1, board: { ...structuredClone(savedGame.board), id: undefined } };
  const opened = await afterRestart.handleOperator.importFile(zlib.gzipSync(JSON.stringify(firstVersionFile)));
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.notEqual(replyOf(opened).board?.id, boardId, 'a version 1 file names no board, so it opens as a new one');
  const unnamedCurrentFile = { ...structuredClone(savedGame), board: { ...structuredClone(savedGame.board), id: undefined } };
  const refused = await afterRestart.handleOperator.importFile(zlib.gzipSync(JSON.stringify(unnamedCurrentFile)));
  assert.match(String(replyOf(refused).error), /names its board by a UUID/);
});

test('a board linked to a folder in its worktree writes board.jsonl and its media there, writes nothing when nothing changed, merges a pulled change with a local one, follows the folder on its own, and stops writing while the file is mid-merge', async () => {
  const { default: sharp } = await import('sharp');
  const worktree = path.join(fixture.tmpDir, PLANNER_ID);
  fs.mkdirSync(path.join(worktree, 'pics'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'pics', 'shot.png'), await sharp({ create: { width: 32, height: 16, channels: 3, background: '#d06b4f' } }).png().toBuffer());
  const picture = (await whiteboard(PLANNER_ID, { sub: 'attach', path: 'pics/shot.png' })).body.media as BoxMedia;
  const boardId = await newBoard('Linked plan');
  const box = (id: string, title: string, x: number) => ({ op: 'add', element: { kind: 'box', id, title, place: { at: { x, y: 40 } } } });
  const put = async (ops: unknown[]) => {
    const reply = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  };
  await put([box('b', 'Second', 400), { op: 'add', element: { kind: 'box', id: 'a', title: 'First', place: { at: { x: 40, y: 40 } }, media: picture } }, { op: 'add', element: { kind: 'wire', id: 'a-b', from: 'a', to: 'b' } }]);
  const refused = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'board', link: '../outside' }] });
  assert.match(String(refused.body.error), /climbs out/);
  const intoGit = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'board', link: 'sub/.GIT/boards' }] });
  assert.match(String(intoGit.body.error), /leads into \.git/);
  await put([{ op: 'board', link: 'boards/plan' }]);
  const otherBoardId = await newBoard('Second board on the folder');
  for (const sameFolder of ['boards/./plan/', 'Boards/Plan']) {
    const sharedFolder = await whiteboard(PLANNER_ID, { sub: 'put', board: otherBoardId, ops: [{ op: 'board', link: sameFolder }] });
    assert.equal(sharedFolder.status, 409, sameFolder);
    assert.match(String(sharedFolder.body.error), /Linked plan already links/);
  }
  await whiteboard(PLANNER_ID, { sub: 'connect', board: boardId });
  plannerBoardIds.push(boardId);
  await boardOf(PLANNER_ID, boardId);

  const documentPath = path.join(worktree, 'boards', 'plan', 'board.jsonl');
  const eventually = async (check: () => Promise<boolean> | boolean, label: string) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(await check(), label);
  };
  const documentText = () => (fs.existsSync(documentPath) ? fs.readFileSync(documentPath, 'utf8') : '');
  const titlesInDocument = () => documentText().split('\n').slice(1).filter(Boolean).map((line) => JSON.parse(line) as { id: string; title?: string }).map((element) => `${element.id}:${element.title ?? ''}`);
  await eventually(() => documentText() !== '', 'linking writes board.jsonl into the folder');
  assert.deepEqual(titlesInDocument(), ['a:First', 'a-b:', 'b:Second'], 'one element per line, sorted by id, after the header');
  assert.equal(fs.existsSync(path.join(worktree, 'boards', 'plan', 'media', `${picture.asset}.png`)), true, 'the media lands in media/ by its hash');
  assert.equal(documentText().includes(worktree), false, 'the folder carries no path from this machine');

  await put([{ op: 'set', id: 'b', fields: { title: 'Second, saved' } }]);
  await eventually(() => titlesInDocument().includes('b:Second, saved'), 'a board change reaches board.jsonl within a few seconds');
  const settledStat = fs.statSync(documentPath);
  await boardOf(PLANNER_ID, boardId);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(fs.statSync(documentPath).mtimeMs, settledStat.mtimeMs, 'a board that did not change leaves the file alone, so git sees nothing');

  const linesById = () => new Map(documentText().split('\n').slice(1).filter(Boolean).map((line) => [(JSON.parse(line) as { id: string }).id, line]));
  const boxIdsBottomUp = async () => Object.values((await boardOf(PLANNER_ID, boardId)).board.elements).filter((element) => element.kind === 'box').map((element) => element.id);
  const linesBeforeRestack = linesById();
  await put([{ op: 'order', ids: ['b'], to: 'front' }]);
  const restackedIds = () => [...linesById()].filter(([id, line]) => linesBeforeRestack.get(id) !== line).map(([id]) => id);
  await eventually(() => restackedIds().length > 0, 'a restack reaches board.jsonl');
  assert.equal(restackedIds().length, 1, 'a restack rewrites one line, so git merges it like any edit');
  assert.deepEqual([...linesById().keys()], ['a', 'a-b', 'b'], 'lines stay sorted by id');
  const stackKeyOf = (id: string) => (JSON.parse(linesById().get(id) ?? '{}') as { stack?: string }).stack ?? '';
  fs.writeFileSync(documentPath, documentText().replace(linesById().get('b') ?? '', (linesById().get('b') ?? '').replace(`"stack":"${stackKeyOf('b')}"`, `"stack":"${stackKeyOf('a').slice(0, -1)}0${stackKeyOf('a').slice(-1)}"`)));
  await eventually(async () => (await boxIdsBottomUp()).join() === 'b,a', 'a pulled restack stacks the board as the folder has it');

  const pulledText = documentText().replace('"title":"Second, saved"', '"title":"Second, pulled"');
  await put([{ op: 'set', id: 'a', fields: { title: 'First, local' } }]);
  fs.writeFileSync(documentPath, pulledText);
  const merged = await boardOf(PLANNER_ID, boardId);
  assert.deepEqual([merged.board.elements.a?.title, merged.board.elements.b?.title], ['First, local', 'Second, pulled'], 'a pulled change and an unsaved local change on other elements both survive');
  await eventually(() => titlesInDocument().includes('a:First, local') && titlesInDocument().includes('b:Second, pulled'), 'the merged board is written back');

  const listedBoard = async () => ((await whiteboard(PLANNER_ID, { sub: 'list', all: true })).body.boards as { id: string; version: number; link: { path: string; state: string; text: string } | null }[]).find((board) => board.id === boardId);
  const versionBeforeWatch = (await listedBoard())?.version ?? 0;
  fs.writeFileSync(documentPath, documentText().replace('"title":"Second, pulled"', '"title":"Second, pulled again"'));
  await eventually(async () => ((await listedBoard())?.version ?? 0) > versionBeforeWatch, 'the board follows the folder without being read');
  assert.equal((await boardOf(PLANNER_ID, boardId)).board.elements.b?.title, 'Second, pulled again');
  assert.deepEqual(((await listedBoard())?.link), { path: 'boards/plan', state: 'in-sync', text: 'In sync with the folder' });

  const conflicted = `<<<<<<< HEAD\n${documentText()}=======\n>>>>>>> theirs\n`;
  fs.writeFileSync(documentPath, conflicted);
  const keptBoard = await boardOf(PLANNER_ID, boardId);
  assert.equal(keptBoard.board.elements.b?.title, 'Second, pulled again', 'an unreadable file leaves the board as it was');
  assert.equal((await listedBoard())?.link?.state, 'broken');
  await put([{ op: 'set', id: 'b', fields: { title: 'Edited mid-merge' } }]);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(fs.readFileSync(documentPath, 'utf8'), conflicted, 'a file mid-merge is never written over');
  fs.writeFileSync(documentPath, conflicted.split('\n').slice(1, -3).join('\n').concat('\n'));
  await eventually(async () => (await listedBoard())?.link?.state === 'in-sync', 'a resolved file brings the link back in step');

  const mediaFolder = path.join(worktree, 'boards', 'plan', 'media');
  const pictureFile = path.join(mediaFolder, `${picture.asset}.png`);
  const pulledAheadOfItsBoard = path.join(mediaFolder, `${'a'.repeat(64)}.png`);
  fs.writeFileSync(pulledAheadOfItsBoard, 'x');
  await put([{ op: 'set', id: 'a', fields: { media: null } }]);
  await eventually(() => !fs.existsSync(pictureFile), 'media of a removed card leaves the folder');
  assert.equal(fs.existsSync(pulledAheadOfItsBoard), true, 'media the board never synced stays, as a pull lands it before its board.jsonl');
  fs.rmSync(pulledAheadOfItsBoard);

  await put([{ op: 'board', link: null }]);
  assert.equal((await listedBoard())?.link, null);
  await put([box('c', 'Made while unlinked', 800)]);
  await put([{ op: 'board', link: 'boards/plan' }]);
  await eventually(() => titlesInDocument().includes('c:Made while unlinked'), 'linking again keeps what the board gained while unlinked');
  assert.equal((await boardOf(PLANNER_ID, boardId)).board.elements.c?.title, 'Made while unlinked');

  await shutDown(fixture.booted);
  fixture.booted = await boot();
  await eventually(async () => (await listedBoard())?.link?.state === 'in-sync', 'a linked board picks its folder up again after a restart');
  const versionAfterRestart = (await listedBoard())?.version ?? 0;
  fs.writeFileSync(documentPath, documentText().replace('"title":"Made while unlinked"', '"title":"Pulled after the restart"'));
  await eventually(async () => ((await listedBoard())?.version ?? 0) > versionAfterRestart, 'the board follows its folder after a restart without being read');

  const builderDocumentPath = path.join(fixture.tmpDir, BUILDER_ID, 'boards', 'plan', 'board.jsonl');
  await put([{ op: 'board', codeSessionId: BUILDER_ID }]);
  await eventually(() => fs.existsSync(builderDocumentPath), 'a new code session gets the folder in its own worktree');
  const versionBeforeMove = (await listedBoard())?.version ?? 0;
  fs.writeFileSync(builderDocumentPath, fs.readFileSync(builderDocumentPath, 'utf8').replace('"title":"Pulled after the restart"', '"title":"Pulled in the new worktree"'));
  await eventually(async () => ((await listedBoard())?.version ?? 0) > versionBeforeMove, 'the board follows the folder of its new worktree without being read');

  fs.rmSync(path.dirname(builderDocumentPath), { recursive: true });
  await eventually(async () => (await listedBoard())?.link?.state === 'broken', 'a folder taken away by git shows as broken');
  await boardOf(PLANNER_ID, boardId);
  await put([{ op: 'set', id: 'c', fields: { title: 'Edited while the folder is gone' } }]);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(fs.existsSync(builderDocumentPath), false, 'a folder git took away is not written back, so switching branches stays possible');

  await put([{ op: 'board', link: null }]);
  assert.equal((await listedBoard())?.link, null);
});

test('deleting a linked board takes its board.jsonl and media out of the worktree, removes the folder once empty, and leaves files it did not write', async () => {
  const { default: sharp } = await import('sharp');
  const worktree = path.join(fixture.tmpDir, PLANNER_ID);
  fs.mkdirSync(path.join(worktree, 'pics'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'pics', 'gone.png'), await sharp({ create: { width: 16, height: 16, channels: 3, background: '#4f8bd0' } }).png().toBuffer());
  const picture = (await whiteboard(PLANNER_ID, { sub: 'attach', path: 'pics/gone.png' })).body.media as BoxMedia;
  const linkedBoardIn = async (title: string, link: string) => {
    const boardId = await newBoard(title);
    const reply = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'shot', title: 'Shot', place: { at: { x: 40, y: 40 } }, media: picture } }, { op: 'board', link }] });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const folder = path.join(worktree, ...link.split('/'));
    const linkStateOf = async () => ((await whiteboard(PLANNER_ID, { sub: 'list', all: true })).body.boards as { id: string; link: { state: string } | null }[]).find((board) => board.id === boardId)?.link?.state;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(fs.existsSync(path.join(folder, 'media', `${picture.asset}.png`)) && await linkStateOf() === 'in-sync')) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fs.existsSync(path.join(folder, 'board.jsonl')), true, `${link} gets board.jsonl`);
    return { boardId, folder };
  };

  const alone = await linkedBoardIn('Folder of its own', 'boards/gone');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'delete', board: alone.boardId })).status, 200);
  assert.equal(fs.existsSync(alone.folder), false, 'a folder holding only what the board wrote leaves with it');

  const shared = await linkedBoardIn('Folder with notes', 'boards/kept');
  fs.writeFileSync(path.join(shared.folder, 'notes.md'), 'mine');
  fs.writeFileSync(path.join(shared.folder, 'media', `${'d'.repeat(64)}.png`), 'not the board');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'delete', board: shared.boardId })).status, 200);
  assert.deepEqual(fs.readdirSync(shared.folder, { recursive: true }).map(String).sort(), ['media', path.join('media', `${'d'.repeat(64)}.png`), 'notes.md'], 'only what the board wrote leaves');

  const refused = await linkedBoardIn('Folder it stopped writing to', 'boards/refused');
  fs.writeFileSync(path.join(refused.folder, 'board.jsonl'), 'not a board, a teammate file\n');
  await whiteboard(PLANNER_ID, { sub: 'get', board: refused.boardId });
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'delete', board: refused.boardId })).status, 200);
  assert.equal(fs.readFileSync(path.join(refused.folder, 'board.jsonl'), 'utf8'), 'not a board, a teammate file\n', 'a board.jsonl the board did not write stays, with the folder');
  assert.equal(fs.existsSync(path.join(refused.folder, 'media', `${picture.asset}.png`)), true, 'media stays while the folder holds a board.jsonl the board did not write');
});

test('a linked board takes a pulled stroke and a teammate note as written, never takes a session feed from the folder, and a pull it cannot apply leaves the folder untouched by later edits', async () => {
  const worktree = path.join(fixture.tmpDir, PLANNER_ID);
  const boardId = await newBoard('Pulled from a teammate');
  const put = async (ops: unknown[]) => {
    const reply = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  };
  await put([{ op: 'add', element: { kind: 'box', id: 'mine', title: 'Mine', feeds: ['sessions'], place: { at: { x: 40, y: 40 } } } }, { op: 'board', link: 'boards/pulls' }]);
  const documentPath = path.join(worktree, 'boards', 'pulls', 'board.jsonl');
  const eventually = async (check: () => Promise<boolean> | boolean, label: string) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(await check(), label);
  };
  const documentText = () => (fs.existsSync(documentPath) ? fs.readFileSync(documentPath, 'utf8') : '');
  const linkStateOf = async () => ((await whiteboard(PLANNER_ID, { sub: 'list', all: true })).body.boards as { id: string; link: { state: string; text: string } | null }[]).find((board) => board.id === boardId)?.link;
  await eventually(() => documentText() !== '', 'linking writes board.jsonl');

  const strokeLine = JSON.stringify({ kind: 'stroke', id: 'teammate-ink', points: [0, 0, 40, 40], tone: 'blue', width: 5 });
  const noteLine = JSON.stringify({ kind: 'box', id: 'teammate-note', title: 'From a teammate', shape: 'note', author: 'Teammate', feeds: ['sessions'], place: { at: { x: 40, y: 240 } } });
  fs.writeFileSync(documentPath, `${documentText()}${strokeLine}\n${noteLine}\n`);
  const pulled = await whiteboard(PLANNER_ID, { sub: 'get', board: boardId });
  const pulledById = new Map((pulled.body.elements as Record<string, unknown>[]).map((element) => [element.id, element]));
  assert.equal(pulledById.get('teammate-ink')?.kind, 'stroke', 'a pulled stroke lands on the board');
  const pulledNote = pulledById.get('teammate-note');
  assert.deepEqual([pulledNote?.author, pulledNote?.width], ['Teammate', undefined], 'a pulled note keeps its author and width as written');
  assert.deepEqual([pulledNote?.feeds, pulledById.get('mine')?.feeds], [undefined, ['sessions']], 'the session feed stays as the operator set it here, since a page frame can reach the network');
  assert.equal((await linkStateOf())?.state, 'in-sync');

  const pulledText = documentText();
  const tooManyLines = Array.from({ length: 5001 }, (_, index) => JSON.stringify({ kind: 'box', id: `pulled-${index}`, title: `Pulled ${index}`, place: { at: { x: index, y: 600 } } })).join('\n');
  const oversizedText = `${pulledText}${tooManyLines}\n`;
  fs.writeFileSync(documentPath, oversizedText);
  await whiteboard(PLANNER_ID, { sub: 'get', board: boardId });
  await eventually(async () => (await linkStateOf())?.state === 'broken', 'a pull the board cannot take shows as broken');
  await put([{ op: 'set', id: 'mine', fields: { title: 'Mine, edited after the pull' } }]);
  await whiteboard(PLANNER_ID, { sub: 'get', board: boardId });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(documentText(), oversizedText, 'the pulled file is never written over with the board it could not reach');

  await put([{ op: 'board', link: null }]);
});

test('refs are checked in the code session worktree: a missing file, a line past the end and a path leaving the worktree land as warnings on the put that wrote them, and get --layout repeats them all', async (context) => {
  const worktree = path.join(fixture.tmpDir, PLANNER_ID);
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'src', 'feed.ts'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(fixture.tmpDir, 'outside.ts'), 'secret\n');
  fs.symlinkSync(path.join(fixture.tmpDir, 'outside.ts'), path.join(worktree, 'src', 'escape.ts'));
  const boardId = await newBoard('anchored');

  const put = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: {
      kind: 'box', id: 'parse', title: 'Parse', place: { at: { x: 40, y: 40 } }, refs: ['src/feed.ts#L2-L3', 'src/gone.ts', 'src/feed.ts#L9', '../outside.ts'],
      lines: [{ text: 'readFeed()', style: 'code' }],
    } },
    { op: 'add', element: { kind: 'box', id: 'n1', shape: 'note', title: 'what about drafts?', place: { at: { x: 40, y: 300 } }, refs: ['src/escape.ts'] } },
  ] });
  const expectedWarnings = [
    'ref src/gone.ts on box parse: no such file',
    'ref src/feed.ts#L9 on box parse: the file has 3 lines',
    'ref ../outside.ts on box parse: a path with .. is never read; name the file relative to the code session worktree',
    'ref src/escape.ts on box n1: the path leads outside the code session worktree, so it was not read',
  ];
  assert.equal(put.status, 200);
  assert.deepEqual(put.body.warnings, expectedWarnings);
  const unrelatedPut = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'save', title: 'Save', place: { at: { x: 400, y: 40 } }, refs: ['src/feed.ts#L4'] } },
  ] });
  assert.deepEqual(unrelatedPut.body.warnings, ['ref src/feed.ts#L4 on box save: the file has 3 lines']);
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'remove', id: 'save' }] })).status, 200);

  const laidOut = await runPlannerCli(context, ['whiteboard', 'get', boardId, '--layout']);
  assert.equal(laidOut.exitCode, 0);
  const { review } = JSON.parse(laidOut.printed) as { review: unknown };
  assert.deepEqual(review, { codeSessionId: PLANNER_ID, anchorWarnings: expectedWarnings, stepWarnings: [], uncoveredPaths: [], worthALook: [], flaggedStepIds: [], notChecked: null, linkStates: [] });
});

test('a board with no code session takes the first session of its project that connects, a session of another project leaves it, and the other sessions hear of it', async () => {
  const boardId = await newBoard('unclaimed');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'board', codeSessionId: null }] })).status, 200);

  assert.equal((await whiteboard(BUILDER_ID, { sub: 'connect', board: boardId })).status, 200);
  assert.equal(((await boardOf(BUILDER_ID, boardId)).board as { codeSessionId?: string | null }).codeSessionId, null);

  assert.equal((await whiteboard(PLANNER_ID, { sub: 'connect', board: boardId })).status, 200);
  const plannerRead = await boardOf(PLANNER_ID, boardId);
  assert.equal((plannerRead.board as { codeSessionId?: string | null }).codeSessionId, PLANNER_ID);
  const builderRead = await boardOf(BUILDER_ID, boardId);
  assert.deepEqual(builderRead.changes.map((change) => change.summary), [`Glimmervoid set the code session to ${PLANNER_ID}`]);
});

test('a box placed near another keeps its place when that box is removed, and a box with no place is refused', async () => {
  const boardId = await newBoard('regroup');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'parse', title: 'Parse', place: { at: { x: 40, y: 40 } } } },
    { op: 'add', element: { kind: 'box', id: 'save', title: 'Save', place: { at: { x: 350, y: 40 } } } },
  ] })).status, 200);

  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'aside', title: 'Aside', place: { near: { of: 'save', side: 'right' } } } },
    { op: 'remove', id: 'save' },
    { op: 'set', id: 'aside', fields: { title: 'Aside, kept' } },
  ] })).status, 200);
  const afterRemove = (await boardOf(PLANNER_ID, boardId)).board.elements.aside;
  assert.ok(pointOfStored(afterRemove), 'a box near a removed box keeps where it stood');

  const placeless = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'lost', title: 'Lost' } }] });
  assert.equal(placeless.status, 400);
  assert.match(String(placeless.body.error), /needs a place/);
});

test('an align op gives boxes of ragged heights one top and one height as a row, one left and one width as a column, and refuses an id that is not a placed box', async () => {
  const boardId = await newBoard('aligned');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'short', title: 'Short', place: { at: { x: 40, y: 60 } } } },
    { op: 'add', element: { kind: 'box', id: 'tall', title: 'Tall', place: { at: { x: 350, y: 40 } }, lines: [{ text: 'one' }, { text: 'two' }, { text: 'three' }] } },
    { op: 'add', element: { kind: 'box', id: 'wide', title: 'Wide', place: { at: { x: 700, y: 90 } }, width: 300 } },
    { op: 'align', ids: ['short', 'tall', 'wide'], as: 'row' },
  ] })).status, 200);
  const row = (await boardOf(PLANNER_ID, boardId)).board.elements;
  assert.deepEqual([pointOfStored(row.short), pointOfStored(row.tall), pointOfStored(row.wide)], [{ x: 40, y: 40 }, { x: 350, y: 40 }, { x: 700, y: 40 }]);
  const rowHeight = Number(row.tall?.height);
  assert.deepEqual([row.short?.height, row.wide?.height], [rowHeight, rowHeight]);
  assert.ok(rowHeight > 60, 'the row takes the height of its tallest box');

  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'align', ids: ['short', 'wide'], as: 'column' }] })).status, 200);
  const column = (await boardOf(PLANNER_ID, boardId)).board.elements;
  assert.deepEqual([pointOfStored(column.short), column.short?.width, pointOfStored(column.wide), column.wide?.width], [{ x: 40, y: 40 }, 300, { x: 40, y: 40 }, 300]);

  const refused = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'align', ids: ['short', 'missing'], as: 'row' }] });
  assert.equal(refused.status, 400);
  assert.match(String(refused.body.error), /op 1: align names missing, which is not a placed box/);

  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'banded', title: 'Banded', place: 'plan', step: { status: 'planned' } } }] })).status, 200);
  const unplacedBesideANearAdd = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'beside', title: 'Beside', place: { near: { of: 'banded', side: 'right', gap: 60 } } } },
    { op: 'align', ids: ['banded', 'short'], as: 'row' },
  ] });
  assert.equal(unplacedBesideANearAdd.status, 400);
  assert.match(String(unplacedBesideANearAdd.body.error), /op 2: align names banded, which is not a placed box/);

  const everyOpAnAlign = Array.from({ length: WHITEBOARD_LIMITS.opsPerPut / 2 + 1 }, () => ({ op: 'align', ids: ['short', 'wide'], as: 'row' }));
  const pastTheOpCap = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: everyOpAnAlign });
  assert.equal(pastTheOpCap.status, 400);
  assert.match(String(pastTheOpCap.body.error), /the put changes more than \d+ elements once its align ops are counted box by box/);
});

test('an order op restacks boxes among their kind to the front, back, forward or backward, the agent reads the new order, it survives a restart, and an id of only digits is refused', async () => {
  const boardId = await newBoard('restacked');
  const boxAt = (id: string, x: number) => ({ op: 'add', element: { kind: 'box', id, title: id, place: { at: { x, y: 40 } } } });
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [boxAt('first', 40), boxAt('second', 80), boxAt('third', 120), boxAt('fourth', 160)] })).status, 200);
  const boxOrder = async () => Object.values((await boardOf(PLANNER_ID, boardId)).board.elements).flatMap((element) => (element?.kind === 'box' ? [element.id] : []));
  const restack = async (ids: string[], to: string) => assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'order', ids, to }] })).status, 200);
  await restack(['first'], 'front');
  assert.deepEqual(await boxOrder(), ['second', 'third', 'fourth', 'first']);
  await restack(['third', 'first'], 'back');
  assert.deepEqual(await boxOrder(), ['third', 'first', 'second', 'fourth']);
  await restack(['third'], 'forward');
  assert.deepEqual(await boxOrder(), ['first', 'third', 'second', 'fourth']);
  await restack(['fourth'], 'backward');
  assert.deepEqual(await boxOrder(), ['first', 'third', 'fourth', 'second']);
  await shutDown(fixture.booted);
  fixture.booted = await boot();
  assert.deepEqual(await boxOrder(), ['first', 'third', 'fourth', 'second'], 'the restacked order survives a restart');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [boxAt('7', 200)] })).status, 200);
  const digitsOnly = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'order', ids: ['7'], to: 'front' }] });
  assert.equal(digitsOnly.status, 400, 'an id of only digits always draws first, so restacking it is refused rather than reported done');
  assert.match(String(digitsOnly.body.error), /an id of only digits/);
  const refused = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'order', ids: ['missing'], to: 'front' }] });
  assert.equal(refused.status, 400);
  assert.match(String(refused.body.error), /op 1: order names missing, which is not on the board/);
});

test('a wire ends at a free point, takes a route and arrowheads, survives a restart, goes when its box goes, and still refuses an end that is no box', async () => {
  const boardId = await newBoard('free ends');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'anchor', title: 'Anchor', place: { at: { x: 40, y: 40 } } } },
    { op: 'add', element: { kind: 'wire', id: 'pointing', from: 'anchor', to: { x: 500, y: 60 }, route: 'curved', arrows: 'both' } },
    { op: 'add', element: { kind: 'wire', id: 'floating', from: { x: 0, y: 400 }, to: { x: 300, y: 400 }, route: 'sharp', arrows: 'none' } },
  ] })).status, 200);
  const refused = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'wire', id: 'dangling', from: 'nowhere', to: { x: 0, y: 0 } } }] });
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(refused.body), /starts at nowhere, which is not a box/);
  await shutDown(fixture.booted);
  fixture.booted = await boot();
  const restarted = Board.parse((await whiteboard(PLANNER_ID, { sub: 'get', board: boardId })).body.board);
  const pointing = restarted.elements.get('pointing');
  const floating = restarted.elements.get('floating');
  assert.ok(pointing?.kind === 'wire' && floating?.kind === 'wire');
  assert.deepEqual([pointing.to, pointing.route, pointing.arrows, floating.from, floating.route, floating.arrows], [{ x: 500, y: 60 }, 'curved', 'both', { x: 0, y: 400 }, 'sharp', 'none'], 'free ends, routes and arrowheads survive a restart');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'remove', id: 'anchor' }] })).status, 200);
  const afterRemoval = Board.parse((await whiteboard(PLANNER_ID, { sub: 'get', board: boardId })).body.board);
  assert.equal(afterRemoval.elements.get('pointing'), undefined, 'removing a box removes the wire bound to it');
  assert.ok(afterRemoval.elements.get('floating'), 'a wire with two free ends stays');
});

test('every card shape takes a fill tint, an ellipse keeps its shape, a large title grows its box, a bold wire draws bold, a device box refuses a tint, and the styles survive a restart', async () => {
  const boardId = await newBoard('styled');
  const titled = 'A title long enough to wrap';
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'plain', title: titled, place: { at: { x: 40, y: 40 } } } },
    { op: 'add', element: { kind: 'box', id: 'large', title: titled, place: { at: { x: 400, y: 40 } } } },
    { op: 'add', element: { kind: 'box', id: 'choice', shape: 'decision', title: 'Ship?', place: { at: { x: 40, y: 300 } } } },
    { op: 'add', element: { kind: 'box', id: 'oval', shape: 'ellipse', title: 'Start', place: { at: { x: 400, y: 300 } } } },
    { op: 'add', element: { kind: 'wire', id: 'link', from: 'plain', to: 'large' } },
  ] })).status, 200);
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'set', id: 'plain', fields: { tone: 'blue' } },
    { op: 'set', id: 'choice', fields: { tone: 'pink' } },
    { op: 'set', id: 'oval', fields: { tone: 'green' } },
    { op: 'set', id: 'large', fields: { textSize: 'L' } },
    { op: 'set', id: 'link', fields: { width: 'bold' } },
  ] })).status, 200);
  await shutDown(fixture.booted);
  fixture.booted = await boot();
  const styled = Board.parse((await whiteboard(PLANNER_ID, { sub: 'get', board: boardId })).body.board);
  const plain = styled.elements.get('plain');
  const large = styled.elements.get('large');
  const choice = styled.elements.get('choice');
  const link = styled.elements.get('link');
  const oval = styled.elements.get('oval');
  assert.ok(plain?.kind === 'box' && large?.kind === 'box' && choice?.kind === 'box' && link?.kind === 'wire' && oval?.kind === 'box');
  assert.deepEqual([plain.tone, plain.textSize, choice.tone, large.textSize, link.width, oval.shape, oval.tone], ['blue', 'M', 'pink', 'L', 'bold', 'ellipse', 'green'], 'the styles survive a restart');
  const drawn = layoutBoard(styled).elements;
  const drawnPlain = drawn.find((element) => element.id === 'plain');
  const drawnLarge = drawn.find((element) => element.id === 'large');
  const drawnLink = drawn.find((element) => element.id === 'link');
  assert.ok(drawnPlain?.kind === 'box' && drawnLarge?.kind === 'box' && drawnLink?.kind === 'wire');
  assert.ok(drawnLarge.titleLines.length > drawnPlain.titleLines.length && drawnLarge.height > drawnPlain.height, 'a large title wraps sooner and grows its box');
  assert.equal(drawnLink.isBold, true);
  const tintedDevice = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'screen', shape: 'device', device: 'phone', title: 'Screen', tone: 'green', place: { at: { x: 400, y: 300 } } } }] });
  assert.equal(tintedDevice.status, 400);
  assert.match(String(tintedDevice.body.error), /a device box takes no tone/);
});

test('a box placed near another stays where it was drawn when that box moves, and near a box with no drawn place is refused', async () => {
  const boardId = await newBoard('near chain');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'first', title: 'First', place: { at: { x: 40, y: 40 } } } },
    { op: 'add', element: { kind: 'box', id: 'second', title: 'Second', place: { near: { of: 'first', side: 'right' } } } },
    { op: 'add', element: { kind: 'box', id: 'third', title: 'Third', place: { near: { of: 'second', side: 'right' } } } },
  ] })).status, 200);
  const placed = (await boardOf(PLANNER_ID, boardId)).board.elements;
  assert.ok(placed.second && placed.third && !('near' in placed.second) && !('near' in placed.third));

  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'second', fields: { place: { at: { x: 600, y: 400 } } } }] })).status, 200);
  assert.deepEqual(pointOfStored((await boardOf(PLANNER_ID, boardId)).board.elements.third), pointOfStored(placed.third));

  const unplaced = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'step', title: 'Step', place: 'plan', step: {} } },
    { op: 'add', element: { kind: 'box', id: 'beside', title: 'Beside', place: { near: { of: 'step', side: 'right' } } } },
  ] });
  assert.equal(unplaced.status, 400);
  assert.match(String(unplaced.body.error), /has no drawn place yet/);
});

test('the operator connects and disconnects a session from the dashboard, and a removed session leaves every board and keeps the boards only it was on', async () => {
  const boardId = await newBoard('operator links');
  const leaverOnlyBoardId = await newBoard('leaver only');
  const plannerLeft = await whiteboard(PLANNER_ID, { sub: 'disconnect', board: leaverOnlyBoardId });
  assert.equal(plannerLeft.status, 200);
  const client = await dashboardClient(boundPort(running().server));
  const control = await openRecordingSocket<{ type: string; requestId?: string; ok?: boolean; error?: string; summary?: { connectedSessionIds: string[] }; boards?: { id: string; connectedSessionIds: string[] }[] }>(client);
  try {
    const command = async (message: Record<string, unknown> & { requestId: string }) => {
      control.ws.send(JSON.stringify(message));
      return waitForMessage(control.received, (frame) => frame.requestId === message.requestId, `the ${message.type} reply`);
    };

    const connected = await command({ type: 'whiteboard-connect', boardId, sessionId: BUILDER_ID, requestId: 'connect-builder' });
    assert.equal(connected.ok, true);
    assert.ok(connected.summary?.connectedSessionIds.includes(BUILDER_ID));
    const moved = await command({ type: 'whiteboard-op', boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'from-operator', title: 'Operator box', place: { at: { x: 40, y: 40 } } } }], requestId: 'operator-op' });
    assert.equal(moved.ok, true);
    const builderView = await boardOf(BUILDER_ID, boardId);
    assert.deepEqual(builderView.changes.map((change) => change.summary), ['operator added box "Operator box"']);
    const newWhileAttached = await whiteboard(BUILDER_ID, { sub: 'new', title: 'second board' });
    assert.equal(newWhileAttached.status, 409);
    assert.match(String(newWhileAttached.body.error), new RegExp(`board "operator links" \\(${boardId}\\) beside this session`));
    const detached = await command({ type: 'whiteboard-detach', boardId, sessionId: BUILDER_ID, requestId: 'detach-builder' });
    assert.ok(detached.summary?.connectedSessionIds.includes(BUILDER_ID));
    const newAfterDetach = await whiteboard(BUILDER_ID, { sub: 'new', title: 'board after detach' });
    assert.equal(newAfterDetach.status, 409);
    assert.match(String(newAfterDetach.body.error), new RegExp(`this session is already on board "operator links" \\(${boardId}\\)`));
    assert.equal((await command({ type: 'whiteboard-connect', boardId, sessionId: BUILDER_ID, requestId: 'reattach-builder' })).ok, true);

    const disconnected = await command({ type: 'whiteboard-disconnect', boardId, sessionId: BUILDER_ID, requestId: 'disconnect-builder' });
    assert.equal(disconnected.ok, true);
    assert.equal(disconnected.summary?.connectedSessionIds.includes(BUILDER_ID), false);
    const builderBoards = (await whiteboard(BUILDER_ID, { sub: 'list', all: true })).body.boards as { id: string; connectedSessionIds: string[] }[];
    for (const builderBoard of builderBoards.filter((listedBoard) => listedBoard.connectedSessionIds.includes(BUILDER_ID))) await whiteboard(BUILDER_ID, { sub: 'disconnect', board: builderBoard.id });
    assert.equal((await whiteboard(BUILDER_ID, { sub: 'new', title: 'second board' })).status, 200);
    assert.equal((await whiteboard(BUILDER_ID, { sub: 'connect', board: boardId })).status, 200);
    const newWhileSelfConnected = await whiteboard(BUILDER_ID, { sub: 'new', title: 'third board' });
    assert.equal(newWhileSelfConnected.status, 409);
    assert.doesNotMatch(String(newWhileSelfConnected.body.error), /beside this session/);
    await whiteboard(BUILDER_ID, { sub: 'disconnect', board: boardId });
    await Promise.all([
      command({ type: 'whiteboard-connect', boardId, sessionId: BUILDER_ID, requestId: 'racing-connect' }),
      command({ type: 'whiteboard-disconnect', boardId, sessionId: BUILDER_ID, requestId: 'racing-disconnect' }),
    ]);
    assert.equal((await whiteboard(BUILDER_ID, { sub: 'connect', board: boardId })).status, 200);
    const newAfterRacing = await whiteboard(BUILDER_ID, { sub: 'new', title: 'fourth board' });
    assert.equal(newAfterRacing.status, 409);
    assert.doesNotMatch(String(newAfterRacing.body.error), /beside this session/);

    const unknown = await command({ type: 'whiteboard-connect', boardId, sessionId: 'no-such-session', requestId: 'connect-unknown' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error, 'That session is no longer on the dashboard.');

    const leaverConnected = await command({ type: 'whiteboard-connect', boardId, sessionId: LEAVER_ID, requestId: 'connect-leaver' });
    assert.ok(leaverConnected.summary?.connectedSessionIds.includes(LEAVER_ID));
    const leaverOnlyConnected = await command({ type: 'whiteboard-connect', boardId: leaverOnlyBoardId, sessionId: LEAVER_ID, requestId: 'connect-leaver-only' });
    assert.deepEqual(leaverOnlyConnected.summary?.connectedSessionIds, [LEAVER_ID]);
    const framesBeforeRemoval = control.received.length;
    const removed = await command({ type: 'remove-session', id: LEAVER_ID, requestId: 'remove-leaver' });
    assert.equal(removed.ok, true, String(removed.error));
    await waitForMessage(control.received, (frame) => control.received.indexOf(frame) >= framesBeforeRemoval && frame.type === 'whiteboards-snapshot'
      && frame.boards?.some((board) => board.id === boardId && !board.connectedSessionIds.includes(LEAVER_ID)) === true
      && frame.boards.some((board) => board.id === leaverOnlyBoardId && board.connectedSessionIds.length === 0), 'the snapshot without the removed session, still holding the board only it was on');
    const listed = await whiteboard(PLANNER_ID, { sub: 'list' });
    assert.deepEqual((listed.body.boards as { id: string; connectedSessionIds: string[] }[]).filter((board) => board.id === leaverOnlyBoardId).map((board) => board.connectedSessionIds), [[]]);
    assert.equal((await boardOf(PLANNER_ID, leaverOnlyBoardId)).board.version, 0);
  } finally {
    await closeSocket(control.ws);
  }
});

test('the operator undo of an edit an agent changed since is refused and keeps the agent edit, and an undo nobody interfered with lands', async () => {
  const boardId = await newBoard('undo guard');
  const client = await dashboardClient(boundPort(running().server));
  const control = await openRecordingSocket<{ type: string; requestId?: string; ok?: boolean; error?: string; patch?: WhiteboardPatch }>(client);
  try {
    const command = async (message: Record<string, unknown> & { requestId: string }) => {
      control.ws.send(JSON.stringify(message));
      return waitForMessage(control.received, (frame) => frame.requestId === message.requestId, `the ${message.type} reply`);
    };
    const operatorPut = (requestId: string, ops: unknown[], expected?: DiffBefore) => command({ type: 'whiteboard-op', boardId, ops, expected, requestId });
    const undoOf = (requestId: string, patch: WhiteboardPatch | undefined) => {
      assert.ok(patch);
      const step = undoStepOf(patch.before, patch.diff);
      return operatorPut(requestId, step.ops, step.expected);
    };
    await operatorPut('add-boxes', ['shared', 'own'].map((id) => ({ op: 'add', element: { kind: 'box', id, title: 'first', place: { at: { x: 40, y: 40 } } } })));
    const sharedEdit = await operatorPut('edit-shared', [{ op: 'set', id: 'shared', fields: { title: 'operator title' } }]);
    await whiteboard(BUILDER_ID, { sub: 'connect', board: boardId });
    await boardOf(BUILDER_ID, boardId);
    assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'set', id: 'shared', fields: { title: 'builder title' } }] })).status, 200);

    const refused = await undoOf('undo-shared', sharedEdit.patch);
    assert.equal(refused.ok, false);
    assert.match(String(refused.error), /shared changed since that edit/);
    const anchorAdd = await operatorPut('add-anchor', [{ op: 'add', element: { kind: 'box', id: 'anchor', title: 'anchor', place: { at: { x: 400, y: 40 } } } }]);
    const titleEdit = await operatorPut('edit-title', [{ op: 'board', title: 'operator board title' }]);
    await boardOf(BUILDER_ID, boardId);
    assert.equal((await whiteboard(BUILDER_ID, { sub: 'put', board: boardId, ops: [{ op: 'add', element: { kind: 'wire', id: 'builder-wire', from: 'anchor', to: 'shared' } }, { op: 'board', title: 'builder board title' }] })).status, 200);
    assert.match(String((await undoOf('undo-title', titleEdit.patch)).error), /the board title changed since that edit/);
    assert.match(String((await undoOf('undo-anchor', anchorAdd.patch)).error), /builder-wire was added or changed since that edit/);
    const ownEdit = await operatorPut('edit-own', [{ op: 'set', id: 'own', fields: { title: 'operator title' } }]);
    assert.equal((await undoOf('undo-own', ownEdit.patch)).ok, true);

    const elements = (await boardOf(PLANNER_ID, boardId)).board.elements;
    assert.deepEqual(['shared', 'own', 'anchor', 'builder-wire'].map((id) => elements[id]?.title ?? elements[id]?.kind), ['builder title', 'first', 'anchor', 'wire']);
  } finally {
    await closeSocket(control.ws);
  }
});

async function restoreBoardOf(title: string, elements: readonly unknown[]) {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'restore-'));
  let wiring = openWhiteboardWiring({ boardsRoot });
  const boardId = ((await wiring.handleOperator.create(title)) as { summary: { id: string } }).summary.id;
  const operatorPut = async (ops: unknown[], expected?: DiffBefore) => wiring.handleOperator.put(boardId, z.array(OperatorOp).parse(ops), expected);
  const removedBy = async (ops: unknown[]) => {
    const reply = await operatorPut(ops);
    assert.equal(reply.ok, true, String(reply.error));
    assert.ok(reply.patch);
    return reply.patch;
  };
  const undoOf = async (patch: WhiteboardPatch) => {
    const step = undoPutOf(patch);
    return operatorPut(step.ops, step.expected);
  };
  const elementIds = async () => [...((await wiring.handleOperator.get(boardId)).board?.elements.keys() ?? [])];
  const restart = async () => {
    wiring = await restartWhiteboardWiring(wiring, { boardsRoot });
  };
  assert.equal((await operatorPut(elements.map((element) => ({ op: 'add', element })))).ok, true);
  return { boardId, operatorPut, removedBy, undoOf, elementIds, restart, wiring: () => wiring };
}

const restoreBox = (id: string, x = 40) => ({ kind: 'box', id, title: id, place: { at: { x, y: 40 } } });

test('an operator restore built from the places of a removal puts one box, two adjacent boxes, a box with its wires, a box out of its frame, and two removals undone in reverse order back where they were, in memory and in the store', async () => {
  const board = await restoreBoardOf('restored places', [...['b1', 'b2', 'b3', 'b4', 'b5', 'b6'].map((id, index) => restoreBox(id, index * 200)), { kind: 'wire', id: 'w1', from: 'b5', to: 'b6' }, { kind: 'wire', id: 'w2', from: 'b2', to: 'b5' }, restoreBox('b7', 1400), { kind: 'frame', id: 'f1', title: 'frame', contains: ['b6', 'b7'] }, restoreBox('b8', 1600)]);
  const original = await board.elementIds();

  const single = await board.removedBy([{ op: 'remove', id: 'b3' }]);
  assert.deepEqual(single.places, [{ after: 'b2', ids: ['b3'] }]);
  assert.equal((await board.undoOf(single)).ok, true);
  assert.deepEqual(await board.elementIds(), original);

  const adjacentPair = await board.removedBy([{ op: 'remove', id: 'b4' }, { op: 'remove', id: 'b3' }]);
  assert.equal((await board.undoOf(adjacentPair)).ok, true);
  assert.deepEqual(await board.elementIds(), original);

  const boxWithWires = await board.removedBy([{ op: 'remove', id: 'b5' }]);
  assert.deepEqual(boxWithWires.places, [{ after: 'b4', ids: ['b5'] }, { after: 'b6', ids: ['w1', 'w2'] }]);
  assert.equal((await board.undoOf(boxWithWires)).ok, true);
  assert.deepEqual(await board.elementIds(), original);

  const firstRemoval = await board.removedBy([{ op: 'remove', id: 'b4' }]);
  const secondRemoval = await board.removedBy([{ op: 'remove', id: 'b3' }]);
  assert.equal((await board.undoOf(secondRemoval)).ok, true);
  assert.equal((await board.undoOf(firstRemoval)).ok, true);
  assert.deepEqual(await board.elementIds(), original);
  const firstElement = await board.removedBy([{ op: 'remove', id: 'b1' }]);
  assert.deepEqual(firstElement.places, [{ after: null, ids: ['b1'] }]);
  assert.equal((await board.undoOf(firstElement)).ok, true);
  assert.deepEqual(await board.elementIds(), original);

  const framedBox = await board.removedBy([{ op: 'remove', id: 'b6' }]);
  assert.equal((await board.undoOf(framedBox)).ok, true);
  assert.deepEqual(await board.elementIds(), original, 'the frame the removal edited keeps its place in memory');
  await board.restart();
  assert.deepEqual(await board.elementIds(), original, 'the frame the removal edited keeps its place in the store');
});

test('a restore keeps an agent addition at the end, undoes a reorder from its places, and a put that removes or reslots nothing records no places', async () => {
  const board = await restoreBoardOf('restored around others', ['ba', 'bb', 'bc', 'bd'].map((id, index) => restoreBox(id, index * 200)));
  const original = await board.elementIds();
  const edited = await board.operatorPut([{ op: 'set', id: 'ba', fields: { title: 'renamed' } }]);
  assert.deepEqual(edited.patch?.places, []);

  const removal = await board.removedBy([{ op: 'remove', id: 'bb' }]);
  const agent = { id: 'restore-agent', name: 'agent', project: fixture.tmpDir };
  const boardId = board.boardId;
  assert.equal((await board.wiring().putWithoutReadCheck(agent, boardId, z.array(Op).parse([{ op: 'add', element: restoreBox('agent-box', 900) }]))).status, 200);
  assert.equal((await board.undoOf(removal)).ok, true);
  assert.deepEqual(await board.elementIds(), [...original, 'agent-box']);
  assert.equal((await board.operatorPut([{ op: 'remove', id: 'agent-box' }])).ok, true);

  const deletion = await board.removedBy([{ op: 'remove', id: 'bc' }]);
  const reorder = await board.removedBy([{ op: 'order', ids: ['ba'], to: 'front' }]);
  assert.deepEqual(await board.elementIds(), ['bb', 'bd', 'ba']);
  assert.equal((await board.operatorPut([{ op: 'restore', runs: reorder.places }])).ok, true);
  assert.deepEqual(await board.elementIds(), ['ba', 'bb', 'bd']);
  assert.equal((await board.undoOf(deletion)).ok, true);
  assert.deepEqual(await board.elementIds(), original);
});

test('the undo of an operator put that removes as many elements as one put carries is one operator whiteboard-op message that puts every element back in place', async () => {
  const removedIds = Array.from({ length: WHITEBOARD_LIMITS.opsPerPut }, (_unused, index) => `f${index}`);
  const board = await restoreBoardOf('full size undo', [restoreBox('framed')]);
  const seeded = await board.operatorPut(removedIds.map((id) => ({ op: 'add', element: { kind: 'frame', id, title: id, contains: ['framed'] } })));
  assert.equal(seeded.ok, true, String(seeded.error));
  const original = await board.elementIds();
  const removal = await board.removedBy(removedIds.map((id) => ({ op: 'remove', id })));
  const undo = undoPutOf(removal);
  assert.equal(fitsOneUndoPut(undo), true);
  const message = ClientMessage.safeParse({ type: 'whiteboard-op', boardId: board.boardId, ops: undo.ops, expected: undo.expected, requestId: 'full-size-undo' });
  assert.equal(message.success, true, String(message.error?.issues[0]?.message));
  const reply = await board.operatorPut(undo.ops, undo.expected);
  assert.equal(reply.ok, true, String(reply.error));
  assert.deepEqual(await board.elementIds(), original);
});

test('a restore survives a restart on either side of it, and the order read back from the store is the order the server held', async () => {
  const board = await restoreBoardOf('restored across restarts', ['r1', 'r2', 'r3', 'r4', 'r5'].map((id, index) => restoreBox(id, index * 200)));
  const original = await board.elementIds();
  const removal = await board.removedBy([{ op: 'remove', id: 'r2' }, { op: 'remove', id: 'r4' }]);
  await board.restart();
  assert.equal((await board.undoOf(removal)).ok, true);
  const heldInMemory = await board.elementIds();
  assert.deepEqual(heldInMemory, original);
  await board.restart();
  assert.deepEqual(await board.elementIds(), heldInMemory);
});

test('a restore sent beside a set, a remove, an order or an align, or beside a set on the restored element, leaves the store in the order the server holds', async () => {
  const board = await restoreBoardOf('restored beside other ops', ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map((id, index) => restoreBox(id, index * 200)));
  const restoredBeside = async (otherOps: unknown[]) => {
    const removal = await board.removedBy([{ op: 'remove', id: 'm2' }]);
    const reply = await board.operatorPut([...undoStepOf(removal.before, removal.diff).ops, ...otherOps, { op: 'restore', runs: removal.places }]);
    assert.equal(reply.ok, true, String(reply.error));
    const heldInMemory = await board.elementIds();
    await board.restart();
    assert.deepEqual(await board.elementIds(), heldInMemory);
    return heldInMemory;
  };
  assert.deepEqual(await restoredBeside([{ op: 'set', id: 'm5', fields: { title: 'retitled' } }]), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  assert.deepEqual(await restoredBeside([{ op: 'remove', id: 'm6' }]), ['m1', 'm2', 'm3', 'm4', 'm5']);
  assert.deepEqual(await restoredBeside([{ op: 'align', ids: ['m3', 'm4'], as: 'row' }]), ['m1', 'm2', 'm3', 'm4', 'm5']);
  assert.deepEqual(await restoredBeside([{ op: 'set', id: 'm2', fields: { title: 'retitled' } }]), ['m1', 'm2', 'm3', 'm4', 'm5']);
  assert.deepEqual(await restoredBeside([{ op: 'order', ids: ['m3'], to: 'front' }]), ['m1', 'm2', 'm4', 'm5', 'm3']);
});

test('a restore whose anchor has gone puts its run at the end with a warning, and a restore naming a missing element, an id of only digits, an anchor inside a run or an id twice is refused', async () => {
  const board = await restoreBoardOf('restored without anchor', [...['ka', 'kb', 'kc'].map((id, index) => restoreBox(id, index * 200)), restoreBox('7', 800)]);
  const removal = await board.removedBy([{ op: 'remove', id: 'kb' }]);
  assert.equal((await board.operatorPut([{ op: 'remove', id: 'ka' }])).ok, true);
  const fallback = await board.undoOf(removal);
  assert.equal(fallback.ok, true, String(fallback.error));
  assert.deepEqual(fallback.warnings, ['restore puts kb after ka, which is no longer on the board, so they went to the end']);
  assert.deepEqual(await board.elementIds(), ['7', 'kc', 'kb']);

  const refusals = await Promise.all([
    [{ op: 'restore', runs: [{ after: null, ids: ['gone'] }] }],
    [{ op: 'restore', runs: [{ after: null, ids: ['7'] }] }],
    [{ op: 'restore', runs: [{ after: 'kc', ids: ['kb'] }, { after: 'kb', ids: ['kc'] }] }],
    [{ op: 'restore', runs: [{ after: null, ids: ['kb'] }, { after: 'kc', ids: ['kb'] }] }],
  ].map((ops) => board.operatorPut(ops)));
  assert.deepEqual(refusals.map((reply) => reply.error), [
    'op 1: restore names gone, which is not on the board, so nothing changed',
    'op 1: restore names 7, an id of only digits, which always draws first among its kind and cannot be put back in place, so nothing changed',
    'op 1: restore puts a run after kc, which is itself restored, so nothing changed',
    'op 1: restore names kb in two runs, so nothing changed',
  ]);
  assert.deepEqual(await board.elementIds(), ['7', 'kc', 'kb']);
});

test('an agent put carrying a restore is refused, and after an operator restore a viewer is sent tiles that paint a box added later above the restored one', async () => {
  const boardId = await newBoard('restored paint');
  assert.equal((await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: ['pa', 'pb', 'pc'].map((id) => ({ op: 'add', element: restoreBox(id) })) })).status, 200);
  const agentRestore = await whiteboard(PLANNER_ID, { sub: 'put', board: boardId, ops: [{ op: 'restore', runs: [{ after: null, ids: ['pb'] }] }] });
  assert.equal(agentRestore.status, 400);
  type PaintFrame = { type: string; requestId?: string; ok?: boolean; error?: string; patch?: WhiteboardPatch; boardId?: string; version?: number; tiles?: { elements: { paintOrder: number; element: { id: string } }[] }[] };
  const control = await openRecordingSocket<PaintFrame>(await dashboardClient(boundPort(running().server)));
  try {
    const command = async (message: Record<string, unknown> & { requestId: string }) => {
      control.ws.send(JSON.stringify(message));
      return waitForMessage(control.received, (frame) => frame.requestId === message.requestId, `the ${message.type} reply`);
    };
    control.ws.send(JSON.stringify({ type: 'whiteboard-view', boardId, view: { x: 0, y: 0, width: 1200, height: 800 }, lod: 'full', knownVersion: null }));
    await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-tiles' && frame.boardId === boardId, 'the first tiles');
    const removal = await command({ type: 'whiteboard-op', boardId, ops: [{ op: 'remove', id: 'pa' }], requestId: 'remove-pa' });
    assert.ok(removal.patch);
    assert.equal((await command({ type: 'whiteboard-op', boardId, ops: [{ op: 'add', element: restoreBox('later') }], requestId: 'add-later' })).ok, true);
    const step = undoStepOf(removal.patch.before, removal.patch.diff);
    const restored = await command({ type: 'whiteboard-op', boardId, ops: [...step.ops, { op: 'restore', runs: removal.patch.places }], expected: step.expected, requestId: 'restore-pa' });
    assert.equal(restored.ok, true, String(restored.error));
    const tiles = await waitForMessage(control.received, (frame) => frame.type === 'whiteboard-tiles' && frame.version === restored.patch?.toVersion, 'the tiles after the restore');
    const paintOrderById = new Map(tiles.tiles?.flatMap((tile) => tile.elements.map((painted) => [painted.element.id, painted.paintOrder] as const)));
    assert.deepEqual(['pa', 'pb', 'pc', 'later'].map((id) => paintOrderById.has(id)), [true, true, true, true]);
    assert.ok((paintOrderById.get('pa') ?? 0) < (paintOrderById.get('pb') ?? 0) && (paintOrderById.get('pc') ?? 0) < (paintOrderById.get('later') ?? 0));
  } finally {
    await closeSocket(control.ws);
  }
});

test('a board the operator attached beside a session stays attached across a restart', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'attached-restart-'));
  const project = path.join(boardsRoot, 'app');
  const agent = { id: 'attached-agent', name: 'agent', project };
  const beforeRestart = openWhiteboardWiring({ boardsRoot, projectOf: () => project });
  const boardId = ((await beforeRestart.handleOperator.create('Beside plan')) as { summary: { id: string } }).summary.id;
  await beforeRestart.handleOperator.connect(boardId, agent.id);

  const afterRestart = await restartWhiteboardWiring(beforeRestart, { boardsRoot, projectOf: () => project });
  await afterRestart.loaded;
  assert.match(String(afterRestart.takeBoardNotice(agent.id, project)), new RegExp(`opened board "Beside plan" \\(${boardId}\\) beside this session`));
  assert.equal((await afterRestart.handleAgent(agent, { sub: 'new', title: 'second' })).status, 409);
  await afterRestart.handleOperator.detach(boardId, agent.id);

  const afterDetachRestart = await restartWhiteboardWiring(afterRestart, { boardsRoot, projectOf: () => project });
  const newWhileConnected = await afterDetachRestart.handleAgent(agent, { sub: 'new', title: 'second' });
  assert.equal(newWhileConnected.status, 409);
  assert.match(String(newWhileConnected.body.ok ? '' : newWhileConnected.body.error), new RegExp(`this session is already on board "Beside plan" \\(${boardId}\\)`));
  await afterDetachRestart.handleAgent(agent, { sub: 'disconnect', board: boardId });
  assert.equal((await afterDetachRestart.handleAgent(agent, { sub: 'new', title: 'second' })).status, 200);
});

test('boards and their connections survive a restart', async () => {
  const boardId = await newBoard('durable');
  await whiteboard(BUILDER_ID, { sub: 'connect', board: boardId });
  await shutDown(fixture.booted);
  fixture.booted = await boot();

  const listed = await whiteboard(PLANNER_ID, { sub: 'list' });
  const boards = listed.body.boards as { id: string; connectedSessionIds: string[] }[];
  const durable = boards.find((board) => board.id === boardId);
  assert.ok(durable, 'the board is listed after the restart');
  assert.deepEqual(durable.connectedSessionIds.sort(), [BUILDER_ID, PLANNER_ID].sort());
});

test('a board an agent creates carries its project, and an unfiled board is filed under the first session that acts on it', async () => {
  const boardId = await newBoard('filed plan');
  assert.equal(Board.parse((await whiteboard(PLANNER_ID, { sub: 'get', board: boardId })).body.board).project, path.join(fixture.tmpDir, PLANNER_ID));

  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'unfiled-'));
  const operatorConnectedProject = path.join(boardsRoot, 'operator-connected');
  const wiring = openWhiteboardWiring({ boardsRoot, projectOf: (sessionId) => (sessionId === 'operator-connected' ? operatorConnectedProject : null) });
  const operatorConnectedBoardId = ((await wiring.handleOperator.create('connected from the dashboard')) as { summary: { id: string } }).summary.id;
  await wiring.handleOperator.connect(operatorConnectedBoardId, 'operator-connected');
  assert.equal((await wiring.handleOperator.get(operatorConnectedBoardId)).board?.project, operatorConnectedProject);

  const unfiledBoardId = ((await wiring.handleOperator.create('unfiled')) as { summary: { id: string } }).summary.id;
  const firstProject = path.join(boardsRoot, 'first');
  const projectOfBoard = async (project: string) => {
    const read = await wiring.handleAgent({ id: `reader-${path.basename(project)}`, name: 'reader', project }, { sub: 'get', board: unfiledBoardId });
    return Board.parse((read.body as { board: unknown }).board).project;
  };
  assert.equal(await projectOfBoard(firstProject), firstProject);
  assert.equal(await projectOfBoard(path.join(boardsRoot, 'second')), firstProject);

  const restartRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'unfiled-restart-'));
  const beforeFiling = openWhiteboardWiring({ boardsRoot: restartRoot });
  const knownSessionBoardId = ((await beforeFiling.handleOperator.create('made before filing')) as { summary: { id: string } }).summary.id;
  const goneSessionBoardId = ((await beforeFiling.handleOperator.create('session gone')) as { summary: { id: string } }).summary.id;
  await beforeFiling.handleOperator.connect(knownSessionBoardId, 'restored-session');
  await beforeFiling.handleOperator.connect(goneSessionBoardId, 'gone-session');
  assert.equal((await beforeFiling.handleOperator.get(knownSessionBoardId)).board?.project, null);
  const restoredProject = path.join(restartRoot, 'restored');
  const afterRestart = await restartWhiteboardWiring(beforeFiling, { boardsRoot: restartRoot, projectOf: (sessionId) => (sessionId === 'restored-session' ? restoredProject : null) });
  await afterRestart.fileUnfiledBoards();
  await afterRestart.close();
  const projectAfterAnotherRestart = async (boardId: string) => {
    const readAfterRestart = openWhiteboardWiring({ boardsRoot: restartRoot });
    const project = (await readAfterRestart.handleOperator.get(boardId)).board?.project;
    await readAfterRestart.close();
    return project;
  };
  assert.equal(await projectAfterAnotherRestart(knownSessionBoardId), restoredProject);
  assert.equal(await projectAfterAnotherRestart(goneSessionBoardId), null);
});

test('an agent lists its own project boards in use, all lists every board, a title resolves only in its project, and a board idle 30 days unconnected is archived until a connect or an edit', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'project-scope-'));
  let clockMs = Date.UTC(2026, 0, 1);
  const wiring = openWhiteboardWiring({ boardsRoot, now: () => clockMs });
  const planner = { id: 'scope-planner', name: 'planner', project: path.join(boardsRoot, 'app') };
  const stranger = { id: 'scope-stranger', name: 'stranger', project: path.join(boardsRoot, 'other') };
  const boardId = ((await wiring.handleAgent(planner, { sub: 'new', title: 'App plan' })).body as { board: { id: string } }).board.id;
  const listedIds = async (caller: typeof planner, all: boolean) => ((await wiring.handleAgent(caller, all ? { sub: 'list', all: true } : { sub: 'list' })).body as { boards: { id: string }[] }).boards.map((board) => board.id);

  assert.deepEqual(await listedIds(planner, false), [boardId]);
  assert.deepEqual(await listedIds(stranger, false), []);
  assert.deepEqual(await listedIds(stranger, true), [boardId]);
  assert.equal((await wiring.handleAgent(stranger, { sub: 'get', board: 'App plan', peek: true })).status, 404);
  assert.equal((await wiring.handleAgent(stranger, { sub: 'get', board: boardId, peek: true })).status, 200);
  const unfiledBoardId = ((await wiring.handleOperator.create('Dashboard sketch')) as { summary: { id: string } }).summary.id;
  assert.deepEqual(await listedIds(stranger, false), [unfiledBoardId]);
  assert.equal((await wiring.handleAgent(stranger, { sub: 'get', board: 'Dashboard sketch', peek: true })).status, 200);
  assert.deepEqual(await listedIds(planner, false), [boardId]);

  const archivedAfterIdleDays = async (idleDays: number) => {
    await wiring.handleAgent(planner, { sub: 'disconnect', board: boardId });
    clockMs += idleDays * 24 * 60 * 60 * 1000;
    return wiring.snapshotMessage().boards.find((board) => board.id === boardId)?.isArchived;
  };
  assert.equal(await archivedAfterIdleDays(29), false);
  assert.equal(await archivedAfterIdleDays(2), true);
  assert.deepEqual(await listedIds(planner, false), []);
  assert.ok((await listedIds(planner, true)).includes(boardId));
  assert.equal((await wiring.handleAgent(planner, { sub: 'connect', board: 'App plan' })).status, 200);
  assert.deepEqual(await listedIds(planner, false), [boardId]);

  assert.equal(await archivedAfterIdleDays(31), true);
  await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'board', caption: 'picked back up' }]));
  assert.deepEqual(await listedIds(planner, false), [boardId]);
});

test('once its code session is gone a board checks refs against its project, the next session of its project to connect takes over the refs and keeps them while live, and no agent deletes an unfiled board', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'project-refs-'));
  const project = path.join(boardsRoot, 'app');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(project, 'src', 'real.ts'), 'export {};\n', 'utf8');
  const wiring = openWhiteboardWiring({ boardsRoot, codeContextOf: (sessionId) => (sessionId === 'refs-successor' ? { root: project, buildChangeMap: () => Promise.reject(new Error('no change map in this test')) } : null) });
  const creator = { id: 'refs-creator', name: 'creator', project };
  const successor = { id: 'refs-successor', name: 'successor', project };
  const boardId = ((await wiring.handleAgent(creator, { sub: 'new', title: 'Refs plan' })).body as { board: { id: string } }).board.id;
  await wiring.handleAgent(creator, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'parse', title: 'Parse', place: { at: { x: 40, y: 40 } }, refs: ['src/real.ts', 'src/missing.ts'] } }]) });

  const review = (await wiring.handleOperator.review(boardId)).review;
  assert.equal(review?.notChecked, null);
  assert.deepEqual(review?.anchorWarnings.map((warning) => warning.split(':')[0]), ['ref src/missing.ts on box parse']);

  fs.writeFileSync(path.join(project, 'src', 'lines.ts'), 'one\ntwo\nthree\n', 'utf8');
  await wiring.handleAgent(creator, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'add', element: { kind: 'box', shape: 'note', id: 'note', title: 'Two is odd', place: { at: { x: 40, y: 240 } }, refs: ['src/lines.ts#L2', 'src/lines.ts#L3'] } }]) });
  const staleWarnings = async (): Promise<string[]> => ((await wiring.handleAgent(creator, { sub: 'get', board: boardId, review: true })).body as { review: { anchorWarnings: string[] } }).review.anchorWarnings.filter((warning) => warning.includes('changed since this box was put'));
  assert.deepEqual(await staleWarnings(), []);
  fs.writeFileSync(path.join(project, 'src', 'lines.ts'), 'zero\none\nTWO\nthree\n', 'utf8');
  assert.deepEqual((await staleWarnings()).map((warning) => warning.split(':')[0]), ['ref src/lines.ts#L2 on box note', 'ref src/lines.ts#L3 on box note']);
  await wiring.handleAgent(creator, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'set', id: 'note', fields: { refs: ['src/lines.ts#L2', 'src/lines.ts#L3'] } }]) });
  assert.deepEqual(await staleWarnings(), []);

  await wiring.handleAgent({ id: 'refs-successor', name: 'stranger', project: path.join(boardsRoot, 'other') }, { sub: 'connect', board: boardId });
  assert.equal((await wiring.handleOperator.get(boardId)).board?.codeSessionId, creator.id);
  await wiring.handleAgent(successor, { sub: 'connect', board: boardId });
  assert.equal((await wiring.handleOperator.get(boardId)).board?.codeSessionId, successor.id);
  await wiring.handleAgent({ id: 'refs-latecomer', name: 'latecomer', project }, { sub: 'connect', board: boardId });
  assert.equal((await wiring.handleOperator.get(boardId)).board?.codeSessionId, successor.id);

  const unfiledBoardId = ((await wiring.handleOperator.create('Operator sketch')) as { summary: { id: string } }).summary.id;
  assert.equal((await wiring.handleAgent(successor, { sub: 'delete', board: unfiledBoardId })).status, 403);
  assert.equal((await wiring.handleOperator.get(unfiledBoardId)).board?.project, null);
  await wiring.handleOperator.connect(unfiledBoardId, successor.id);
  assert.equal((await wiring.handleOperator.get(unfiledBoardId)).board?.codeSessionId, successor.id);

  assert.equal((await wiring.handleAgent(successor, { sub: 'delete', board: boardId })).status, 200);

  const movedBoardId = ((await wiring.handleAgent(creator, { sub: 'new', title: 'Moved plan' })).body as { board: { id: string } }).board.id;
  await wiring.handleAgent(creator, { sub: 'put', board: movedBoardId, ops: z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'parse', title: 'Parse', place: { at: { x: 40, y: 40 } }, refs: ['src/real.ts'] } }]) });
  fs.rmSync(project, { recursive: true, force: true });
  const movedReview = (await wiring.handleOperator.review(movedBoardId)).review;
  assert.notEqual(movedReview?.notChecked, null);
  assert.deepEqual(movedReview?.anchorWarnings.filter((warning) => warning.includes('could not be read')), []);
});

test('a new Studio session first prompt names the five newest boards of its project in use, once, and a Focus session hears of none', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'project-notice-'));
  let clockMs = Date.UTC(2026, 0, 1);
  const wiring = openWhiteboardWiring({ boardsRoot, now: () => clockMs, reachesCodeMap: (sessionId) => sessionId !== 'notice-focus' });
  const project = path.join(boardsRoot, 'app');
  const author = { id: 'notice-author', name: 'author', project };
  const newBoardAt = async (caller: typeof author, title: string) => {
    clockMs += 60_000;
    const boardId = ((await wiring.handleAgent(caller, { sub: 'new', title })).body as { board: { id: string } }).board.id;
    await wiring.handleAgent(caller, { sub: 'disconnect', board: boardId });
    return boardId;
  };
  await newBoardAt(author, 'Archived plan');
  clockMs += 31 * 24 * 60 * 60 * 1000;
  const projectBoardIds: string[] = [];
  for (const title of ['Plan 1', 'Plan 2', 'Plan 3', 'Plan 4', 'Plan 5', 'Plan 6']) projectBoardIds.push(await newBoardAt(author, title));
  await newBoardAt({ id: 'notice-stranger', name: 'stranger', project: path.join(boardsRoot, 'other') }, 'Other plan');

  const named = projectBoardIds.slice(1).reverse().map((boardId, index) => `"Plan ${6 - index}" (${boardId})`).join(', ');
  assert.equal(wiring.takeBoardNotice('notice-newcomer', project), `This project has whiteboards from other sessions, newest first: ${named}. Read one with whiteboard get <id>, or connect to follow its changes.`);
  assert.equal(wiring.takeBoardNotice('notice-newcomer', project), null);
  assert.equal(wiring.takeBoardNotice('notice-focus', project), null);
  assert.equal(wiring.takeBoardNotice('notice-elsewhere', path.join(boardsRoot, 'empty')), null);

  const restarted = await restartWhiteboardWiring(wiring, { boardsRoot, now: () => clockMs });
  await restarted.loaded;
  await restarted.handleAgent({ ...author, id: 'notice-newcomer' }, { sub: 'connect', board: projectBoardIds[5] ?? '' });
  assert.equal(restarted.takeBoardNotice(author.id, project), null);
  assert.ok(!restarted.takeBoardNotice('notice-newcomer', project)?.includes('Plan 6'));
});

test('the next prompt tells a connected session once per new change to read the board before changing it, leaving the changes unread', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'prompt-notice-'));
  const wiring = openWhiteboardWiring({ boardsRoot });
  const agent = { id: 'prompt-agent', name: 'prompt agent', project: boardsRoot };
  const created = await wiring.handleAgent(agent, { sub: 'new', title: 'Prompt plan' });
  const boardId = (created.body as { board: { id: string } }).board.id;
  const notice = `Board "Prompt plan" (${boardId}) changed since your last read. Read it with whiteboard get ${boardId} before you change it.`;
  await wiring.handleAgent(agent, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'board', caption: 'agent caption' }]) });
  assert.equal(wiring.takeBoardNotice(agent.id, null), null);

  await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'parse', title: 'Parse', place: { at: { x: 40, y: 40 } } } }]));
  assert.equal(wiring.takeBoardNotice(agent.id, null), notice);
  assert.equal(wiring.takeBoardNotice(agent.id, null), null);
  assert.equal(wiring.snapshotMessage().boards.find((board) => board.id === boardId)?.queuedBySessionId[agent.id], 1);

  await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'set', id: 'parse', fields: { title: 'Parse feed' } }]));
  assert.equal(wiring.takeBoardNotice(agent.id, null), notice);

  const read = await wiring.handleAgent(agent, { sub: 'get', board: boardId });
  assert.deepEqual((read.body as { changes: { summary: string }[] }).changes.map((change) => change.summary), ['operator added box "Parse"; operator renamed "Parse" to "Parse feed"']);
  assert.equal(wiring.takeBoardNotice(agent.id, null), null);

  const otherAgent = { id: 'prompt-other-agent', name: 'other agent', project: boardsRoot };
  await wiring.handleAgent(otherAgent, { sub: 'connect', board: boardId });
  await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'set', id: 'parse', fields: { title: 'Parse queue' } }]));
  await wiring.handleAgent(otherAgent, { sub: 'get', board: boardId });
  const otherPut = await wiring.handleAgent(otherAgent, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'set', id: 'parse', fields: { title: 'Parse stream' } }]) });
  assert.equal(otherPut.status, 200);
  assert.equal(wiring.snapshotMessage().boards.find((board) => board.id === boardId)?.queuedBySessionId[agent.id], 1, 'an agent edit after an unread operator edit of the same card keeps the operator edit queued');
  await wiring.handleAgent(agent, { sub: 'get', board: boardId });
  wiring.takeBoardNotice(agent.id, null);

  await wiring.handleAgent(agent, { sub: 'disconnect', board: boardId });
  await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'n1', shape: 'note', title: 'handle drafts', place: { at: { x: 300, y: 40 } } } }]));
  assert.equal(wiring.takeBoardNotice(agent.id, null), null);
});

test('the same bytes attached at once under an svg and an html name are each stored as the kind their name gives', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'asset-race-'));
  const wiring = openWhiteboardWiring({ boardsRoot });
  await wiring.loaded;
  const markup = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="30" height="10"><rect width="30" height="10"/></svg>';
  const racedPaths = ['race.svg', 'race.html'].map((racedName) => path.join(boardsRoot, racedName));
  for (const racedPath of racedPaths) fs.writeFileSync(racedPath, markup);
  const [asSvg, asPage] = await Promise.all(racedPaths.map((racedPath) => wiring.assets.ingestFile(racedPath)));
  assert.ok(asSvg?.ok && asPage?.ok);
  assert.deepEqual([asSvg.media.kind, asPage.media.kind, asSvg.media.asset], ['image', 'page', asPage.media.asset]);
  assert.equal(fs.readdirSync(path.join(boardsRoot, 'assets')).length, 2);
  assert.deepEqual([asSvg.media, asPage.media].map((media) => wiring.assets.mismatchOf(media)), [null, null]);
});

test('a stored file keeps the preview it was stored with when attached again after a restart, whether or not the preview can be read', async () => {
  const { default: sharp } = await import('sharp');
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'asset-restart-'));
  const wiring = openWhiteboardWiring({ boardsRoot });
  await wiring.loaded;
  const widePath = path.join(boardsRoot, 'wide.png');
  await sharp({ create: { width: 2000, height: 400, channels: 3, background: '#f472b6' } }).png().toFile(widePath);
  const first = await wiring.assets.ingestFile(widePath);
  assert.ok(first.ok && first.media.hasPreview);
  const boardId = ((await wiring.handleOperator.create('wide')) as { summary: { id: string } }).summary.id;
  await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'wide', title: 'wide', media: first.media, place: { at: { x: 0, y: 0 } } } }]));
  fs.rmSync(path.join(boardsRoot, 'assets', `${first.media.asset}.preview.webp`));
  const restarted = await restartWhiteboardWiring(wiring, { boardsRoot });
  await restarted.loaded;
  const again = await restarted.assets.ingestFile(widePath);
  assert.ok(again.ok);
  assert.equal(again.media.hasPreview, false);
  const ffmpegPath = resolveFfmpegPath();
  assert.ok(ffmpegPath, 'ffmpeg-static is installed');
  const clipPath = path.join(boardsRoot, 'clip.webm');
  await execFileAsync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=5:duration=1', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-y', clipPath]);
  const clip = await restarted.assets.ingestFile(clipPath);
  assert.ok(clip.ok && clip.media.hasPreview);
  await restarted.handleOperator.put(boardId, z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'clip', title: 'clip', media: clip.media, place: { at: { x: 0, y: 200 } } } }]));
  fs.writeFileSync(path.join(boardsRoot, 'assets', `${clip.media.asset}.preview.webp`), 'not a picture');
  const restartedAgain = await restartWhiteboardWiring(restarted, { boardsRoot });
  await restartedAgain.loaded;
  const clipAgain = await restartedAgain.assets.ingestFile(clipPath);
  assert.ok(clipAgain.ok);
  assert.equal(clipAgain.media.hasPreview, true);
  assert.equal(restartedAgain.assets.mismatchOf(clip.media), null);
});

test('a video whose ffmpeg crashes or cannot decode it is kept without a first frame, while one whose ffmpeg is killed or runs out of disk is refused so it can be attached again', { skip: process.platform === 'win32' }, async () => {
  const ffmpegPath = resolveFfmpegPath();
  assert.ok(ffmpegPath, 'ffmpeg-static is installed');
  const workRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'poster-failure-'));
  const clipPath = path.join(workRoot, 'clip.webm');
  await execFileAsync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=5:duration=1', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-y', clipPath]);
  const attachScriptPath = path.join(workRoot, 'attach.ts');
  const assetsModuleUrl = new URL('../server/whiteboard/whiteboard-assets.ts', import.meta.url).href;
  fs.writeFileSync(attachScriptPath, `import { createWhiteboardAssetStore } from ${JSON.stringify(assetsModuleUrl)};\nconst store = createWhiteboardAssetStore({ boardsRoot: process.argv[2] });\nawait store.loaded;\nconsole.log(JSON.stringify(await store.ingestFile(process.argv[3])));\n`);
  const attachWithFakeFfmpeg = async (name: string, script: string) => {
    const fakeFfmpegPath = path.join(workRoot, `ffmpeg-${name}`);
    fs.writeFileSync(fakeFfmpegPath, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const { stdout } = await execFileAsync(stableLauncherPath(), [attachScriptPath, fs.mkdtempSync(path.join(workRoot, 'boards-')), clipPath], { env: { ...process.env, FFMPEG_BIN: fakeFfmpegPath } });
    return JSON.parse(stdout) as { ok: boolean; status?: number; media?: { hasPreview: boolean } };
  };
  for (const [name, script] of [['crash', 'kill -SEGV $$'], ['undecodable', 'echo "Invalid data found when processing input" >&2; exit 1']]) {
    const kept = await attachWithFakeFfmpeg(name, script);
    assert.deepEqual([name, kept.ok, kept.media?.hasPreview], [name, true, false], JSON.stringify(kept));
  }
  for (const [name, script] of [['killed', 'kill -KILL $$'], ['disk-full', 'echo "Error writing trailer: No space left on device" >&2; exit 1']]) {
    const refused = await attachWithFakeFfmpeg(name, script);
    assert.deepEqual([name, refused.ok, refused.status], [name, false, 503], JSON.stringify(refused));
  }
});

test('a large picture whose preview write runs out of disk is refused so it can be attached again, while one whose preview cannot be made is kept', async () => {
  const { default: sharp } = await import('sharp');
  const workRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'preview-failure-'));
  const picturePath = path.join(workRoot, 'wide.png');
  await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#336699' } }).png().toFile(picturePath);
  const realSharpUrl = pathToFileURL(createRequire(import.meta.url).resolve('sharp')).href;
  const attachScriptPath = path.join(workRoot, 'attach.ts');
  const assetsModuleUrl = new URL('../server/whiteboard/whiteboard-assets.ts', import.meta.url).href;
  fs.writeFileSync(attachScriptPath, `import { createWhiteboardAssetStore } from ${JSON.stringify(assetsModuleUrl)};\nconst store = createWhiteboardAssetStore({ boardsRoot: process.argv[2] });\nawait store.loaded;\nconsole.log(JSON.stringify(await store.ingestFile(process.argv[3])));\n`);
  const attachWithPreviewWriteFailing = async (name: string, failure: { message: string; code?: string }) => {
    const failingSharpPath = path.join(workRoot, `sharp-${name}.mjs`);
    fs.writeFileSync(failingSharpPath, `import realSharp from ${JSON.stringify(realSharpUrl)};\nexport default function sharp(...options) {\n  const pipeline = realSharp(...options);\n  pipeline.toFile = () => Promise.reject(Object.assign(new Error(${JSON.stringify(failure.message)}), ${JSON.stringify(failure.code ? { code: failure.code } : {})}));\n  return pipeline;\n}\n`);
    const hooksPath = path.join(workRoot, `hooks-${name}.mjs`);
    fs.writeFileSync(hooksPath, `export async function resolve(specifier, context, nextResolve) {\n  if (specifier === 'sharp') return { url: ${JSON.stringify(pathToFileURL(failingSharpPath).href)}, shortCircuit: true };\n  return nextResolve(specifier, context);\n}\n`);
    const registerPath = path.join(workRoot, `register-${name}.mjs`);
    fs.writeFileSync(registerPath, `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hooksPath).href)});\n`);
    const { stdout } = await execFileAsync(stableLauncherPath(), ['--import', registerPath, attachScriptPath, fs.mkdtempSync(path.join(workRoot, 'boards-')), picturePath]);
    return JSON.parse(stdout) as { ok: boolean; status?: number; media?: { hasPreview: boolean } };
  };
  const diskFull = await attachWithPreviewWriteFailing('disk-full', { message: 'write failed', code: 'ENOSPC' });
  assert.deepEqual([diskFull.ok, diskFull.status], [false, 503], JSON.stringify(diskFull));
  const unreadable = await attachWithPreviewWriteFailing('unreadable', { message: 'Input file has corrupt header' });
  assert.deepEqual([unreadable.ok, unreadable.media?.hasPreview], [true, false], JSON.stringify(unreadable));
});

test('a photo turned by its EXIF orientation is sized and drawn upright for the agent picture', async () => {
  const { default: sharp } = await import('sharp');
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'asset-orientation-'));
  const wiring = openWhiteboardWiring({ boardsRoot });
  await wiring.loaded;
  const photoPath = path.join(boardsRoot, 'turned.jpg');
  await sharp({ create: { width: 40, height: 20, channels: 3, background: '#22d3ee' } }).jpeg().withMetadata({ orientation: 6 }).toFile(photoPath);
  const stored = await wiring.assets.ingestFile(photoPath);
  assert.ok(stored.ok);
  assert.deepEqual([stored.media.width, stored.media.height], [20, 40]);
  const dataUri = await wiring.assets.dataUriOf(stored.media, 20, 40);
  const drawn = await sharp(Buffer.from(String(dataUri).replace(/^data:image\/png;base64,/, ''), 'base64')).metadata();
  assert.deepEqual([drawn.width, drawn.height], [20, 40]);
});

test('deleting a board sweeps the pictures no live board shows, sparing a pending attach, a picture still shown elsewhere, and one a put released within the hour', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'asset-sweep-'));
  let clockMs = 1_800_000_000_000;
  const wiring = openWhiteboardWiring({ boardsRoot, now: () => clockMs });
  await wiring.loaded;
  const { default: sharp } = await import('sharp');
  const pictureOf = async (background: string) => {
    const picturePath = path.join(boardsRoot, `${background.slice(1)}.webp`);
    await sharp({ create: { width: 40, height: 20, channels: 3, background } }).webp().toFile(picturePath);
    const stored = await wiring.assets.ingestFile(picturePath);
    assert.ok(stored.ok);
    return stored.media;
  };
  const newBoardId = async (title: string) => ((await wiring.handleOperator.create(title)) as { summary: { id: string } }).summary.id;
  const putBox = (boardId: string, id: string, media: { asset: string } | null) => wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'add', element: { kind: 'box', id, title: id, media, place: { at: { x: 0, y: 0 } } } }]));
  const storedFiles = () => fs.readdirSync(path.join(boardsRoot, 'assets')).sort();
  const filesOf = (assetIds: string[]) => assetIds.map((assetId) => `${assetId}.webp`).sort();
  const shared = await pictureOf('#c084fc');
  const onlyOnDoomed = await pictureOf('#22d3ee');
  const released = await pictureOf('#facc15');
  const doomedId = await newBoardId('doomed');
  const keptId = await newBoardId('kept');
  await putBox(doomedId, 'shared', shared);
  await putBox(doomedId, 'only', onlyOnDoomed);
  await putBox(keptId, 'shared', shared);
  await putBox(keptId, 'released', released);
  clockMs += 11 * 60_000;
  await wiring.handleOperator.put(keptId, z.array(Op).parse([{ op: 'remove', id: 'released' }]));
  const pending = await pictureOf('#4ade80');

  await wiring.handleOperator.remove(doomedId);
  const survivingFiles = filesOf([shared.asset, released.asset, pending.asset]);
  await waitFor(() => storedFiles().length === survivingFiles.length, 'the unused picture was swept');
  assert.deepEqual(storedFiles(), survivingFiles);
  assert.match(String(((await putBox(keptId, 'swept', onlyOnDoomed)) as { error: string }).error), /which no whiteboard attach stored/);
  assert.equal((await putBox(keptId, 'pending', pending)).ok, true);

  const keptFilePath = path.join(boardsRoot, `${keptId}.json`);
  const savedKept = JSON.parse(JSON.stringify({ board: (await wiring.handleOperator.get(keptId)).board, log: [], cursorBySessionId: {}, createdBy: null })) as { board: { elements: Record<string, Record<string, unknown>> } };
  await openBoardStore(boardsRoot).remove(keptId);
  const { media: sharedMedia, ...sharedWithoutMedia } = savedKept.board.elements.shared ?? {};
  const { kind: _kind, mime: _mime, hasPreview: _hasPreview, ...imageFromRelease051 } = sharedMedia as Record<string, unknown>;
  savedKept.board.elements.shared = { ...sharedWithoutMedia, image: imageFromRelease051 };
  savedKept.board.elements.plain = { ...sharedWithoutMedia, id: 'plain', image: null };
  fs.writeFileSync(keptFilePath, JSON.stringify(savedKept));
  clockMs += 61 * 60_000;
  const restarted = await restartWhiteboardWiring(wiring, { boardsRoot, now: () => clockMs });
  await restarted.loaded;
  assert.deepEqual(storedFiles(), filesOf([shared.asset, pending.asset]));
  const migrated = (await restarted.handleOperator.get(keptId)).board?.elements;
  const [sharedBox, plainBox] = [migrated?.get('shared'), migrated?.get('plain')];
  assert.deepEqual([sharedBox?.kind === 'box' ? sharedBox.media : undefined, plainBox?.kind === 'box' ? plainBox.media : undefined], [{ alt: '', ...imageFromRelease051, kind: 'image', mime: 'image/webp', hasPreview: false }, null], 'a board saved by 0.51.0 loads with media');

  fs.writeFileSync(path.join(boardsRoot, `${keptId}.json`), '{"board": "from a newer build"}');
  clockMs += 61 * 60_000;
  await (await restartWhiteboardWiring(restarted, { boardsRoot, now: () => clockMs, logger: { warn: () => {} } })).loaded;
  assert.deepEqual(storedFiles(), filesOf([shared.asset, pending.asset]));
});

test('a board saved with units, panels, columns, lanes and retired fields loads them as step boxes, wires, panel boxes and free boxes stacked where their columns stood, with the retired fields dropped', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'saved-shapes-'));
  const before = openWhiteboardWiring({ boardsRoot });
  const planned = await before.handleOperator.create('planned');
  const plannedId = planned.summary?.id ?? '';
  const stepped = await before.handleOperator.put(plannedId, z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'u1', title: 'Unit', place: 'plan', step: {} } }]));
  assert.equal(stepped.ok, true, stepped.error ?? '');
  const plannedPath = path.join(boardsRoot, `${plannedId}.json`);
  const savedPlanned = JSON.parse(JSON.stringify({ board: (await before.handleOperator.get(plannedId)).board, log: [], cursorBySessionId: {}, createdBy: null })) as { board: Record<string, unknown> & { elements: Record<string, unknown> } };
  await openBoardStore(boardsRoot).remove(plannedId);
  savedPlanned.board.columns = [{ id: 'intake', title: 'Intake' }, { id: 'apply', title: 'Apply' }];
  savedPlanned.board.lanes = [{ id: 'main', label: 'Main', color: 'blue' }];
  savedPlanned.board.legend = [{ tone: 'lane', label: 'per lane' }, { tone: 'plain', dashed: false, back: true, label: 'retry' }];
  savedPlanned.board.elements.u1 = { kind: 'box', id: 'u1', title: 'Unit', step: { status: 'planned', linkedBoardId: 'gone-board' } };
  savedPlanned.board.elements.read = { kind: 'box', id: 'read', title: 'Read', column: 'intake', order: 1, lane: 'main', width: 400 };
  savedPlanned.board.elements.queue = { kind: 'box', id: 'queue', title: 'Queue', column: 'intake', order: 0 };
  savedPlanned.board.elements.write = { kind: 'box', id: 'write', title: 'Write', column: 'apply' };
  savedPlanned.board.elements.pinned = { kind: 'box', id: 'pinned', title: 'Pinned', column: 'apply', at: { x: 900, y: 500 } };
  savedPlanned.board.elements.handoff = { kind: 'wire', id: 'handoff', from: 'read', to: 'write', tone: 'lane', fromOutput: null, back: true };
  savedPlanned.board.elements['intake-frame'] = { kind: 'frame', id: 'intake-frame', title: 'Intake', contains: ['read', 'queue'], loop: true };
  savedPlanned.board.elements.pick = { kind: 'box', id: 'pick', title: 'Pick', shape: 'decision', outputs: [{ id: 'yes', label: 'yes' }], lines: [{ text: 'first', style: 'numbered', icon: 'check', ref: 'README.md' }] };
  savedPlanned.board.elements.schema = { kind: 'unit', id: 'schema', title: 'Add the schema', lines: [], refs: [], status: 'landed', after: [], linkedBoardId: null };
  savedPlanned.board.elements.route = { kind: 'unit', id: 'route', title: 'Serve the route', lines: [], refs: [], status: 'building', after: ['schema'], linkedBoardId: null };
  savedPlanned.board.elements.prior = { kind: 'panel', id: 'prior', title: 'Prior art', lines: [{ text: 'the old router', style: 'item', muted: false, ref: null, key: null }], order: 2 };
  fs.writeFileSync(plannedPath, JSON.stringify(savedPlanned));

  const after = await restartWhiteboardWiring(before, { boardsRoot, logger: { warn: () => {} } });
  await after.loaded;
  const upgraded = Board.parse((await after.handleOperator.get(plannedId) as { board?: unknown }).board);
  assert.deepEqual(planSteps(upgraded).map((step) => [step.boxId, step.label, step.status, step.afterLabels]), [['schema', '1a', 'landed', []], ['u1', '1b', 'planned', []], ['route', '2', 'building', ['1a']]]);
  const placeOf = (boxId: string) => {
    const element = upgraded.elements.get(boxId);
    return element?.kind === 'box' ? pointOfBox(element) : null;
  };
  assert.deepEqual(['queue', 'read', 'write', 'pinned'].map(placeOf), [
    { x: 40, y: 40 },
    { x: -50, y: 114 },
    { x: 530, y: 40 },
    { x: 900, y: 500 },
  ]);
  const handoff = upgraded.elements.get('handoff');
  assert.deepEqual([handoff?.kind === 'wire' && handoff.tone, upgraded.legend.map((entry) => entry.label)], ['plain', ['per lane']]);
  const pick = upgraded.elements.get('pick');
  assert.ok(pick?.kind === 'box');
  const unit = upgraded.elements.get('u1');
  assert.deepEqual([pick.shape, pick.lines, unit?.kind === 'box' ? unit.step : null], ['decision', [{ text: 'first', muted: false, style: 'item', key: null }], { status: 'planned' }]);
  const priorPanel = upgraded.elements.get('prior');
  assert.ok(priorPanel?.kind === 'box');
  assert.deepEqual([priorPanel.shape, priorPanel.title, priorPanel.lines.map((line) => line.text), priorPanel.order, priorPanel.place], ['box', 'Prior art', ['the old router'], 2, 'aside']);
  const renamed = await after.handleOperator.put(plannedId, z.array(Op).parse([{ op: 'board', title: 'renamed' }]));
  assert.equal(renamed.ok, true, renamed.error ?? '');
  const store = openBoardStore(boardsRoot);
  const plannedHead = (await store.loadHeads()).records.find((record) => record.board.id === plannedId);
  const storedPlanned = plannedHead ? await store.loadElements(plannedHead) : null;
  assert.ok(storedPlanned);
  assert.equal(/"kind":"(unit|panel)"|"columns"|"lanes"|"column"|"lane"|"outputs"|"fromOutput"|"back"|"loop"|"linkedBoardId"|"numbered"/.test(JSON.stringify(storedPlanned)), false);
});

test('a Studio session shows onto its repo code map board, beside a map box with near, refuses a board of its own, and updates its card in place, while a Focus session keeps its own board', async () => {
  const { default: sharp } = await import('sharp');
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'studio-show-'));
  const showerDir = fs.mkdtempSync(path.join(fixture.tmpDir, 'studio-shower-'));
  fs.writeFileSync(path.join(showerDir, 'chapter.png'), await sharp({ create: { width: 64, height: 32, channels: 3, background: '#38bdf8' } }).png().toBuffer());
  fs.writeFileSync(path.join(showerDir, 'ticks.png'), await sharp({ create: { width: 64, height: 32, channels: 3, background: '#22c55e' } }).png().toBuffer());
  let mapBoardId = '';
  let isMapLookupFailing = false;
  const studioBoardIdOf = async (sessionId: string) => {
    if (isMapLookupFailing) throw new Error('map store busy');
    return sessionId === 'studio-main' ? mapBoardId : null;
  };
  const wiring = openWhiteboardWiring({ boardsRoot, studioBoardIdOf });
  mapBoardId = ((await wiring.handleOperator.create('Code map: site')) as { summary: { id: string } }).summary.id;
  assert.equal((await wiring.handleOperator.put(mapBoardId, z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'cm-module-docs', title: 'docs', place: { at: { x: 40, y: 40 } } } }, { op: 'add', element: { kind: 'box', id: 'operator-note', title: 'keep this', place: { at: { x: 40, y: 400 } } } }]))).ok, true);
  const orchestrator = { id: 'studio-main', name: 'site main', project: showerDir, cwd: showerDir };

  isMapLookupFailing = true;
  assert.equal((await wiring.handleAgent(orchestrator, { sub: 'show', path: 'chapter.png' })).status, 503);
  assert.equal(wiring.snapshotMessage().boards.length, 1, 'a failed map lookup makes no board of its own');
  isMapLookupFailing = false;

  const shown = await wiring.handleAgent(orchestrator, { sub: 'show', path: 'chapter.png' });
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  assert.equal((shown.body as { board: { id: string } }).board.id, mapBoardId);
  const besideModule = await wiring.handleAgent(orchestrator, { sub: 'show', path: 'ticks.png', near: { of: 'cm-module-docs', side: 'right', gap: 60 } });
  assert.equal(besideModule.status, 200, JSON.stringify(besideModule.body));
  assert.equal(wiring.snapshotMessage().boards.length, 1, 'the Studio session made no board of its own');
  const blindRemoval = await wiring.handleAgent(orchestrator, { sub: 'put', board: mapBoardId, ops: z.array(Op).parse([{ op: 'remove', id: 'operator-note' }]) });
  assert.equal(blindRemoval.status, 409, 'showing does not count as reading the map');
  const ownBoard = await wiring.handleAgent(orchestrator, { sub: 'new', title: 'Chapter ticks' });
  assert.equal(ownBoard.status, 409);
  assert.doesNotMatch(JSON.stringify(ownBoard.body), /disconnect/, 'a Studio session is not told disconnecting frees it to make a board');
  assert.equal((await wiring.handleOperator.get(mapBoardId)).board?.codeSessionId ?? null, null, 'showing does not make the Studio session the code session of the map');
  const shownAgain = await wiring.handleAgent(orchestrator, { sub: 'show', path: 'chapter.png', caption: 'after the fix' });
  assert.equal(shownAgain.status, 200, JSON.stringify(shownAgain.body));
  assert.match((shownAgain.body as { note: string }).note, /updated chapter\.png in place in box shown-1/);

  const focusSession = { id: 'focus-session', name: 'focus', project: showerDir, cwd: showerDir };
  const focusShown = await wiring.handleAgent(focusSession, { sub: 'show', path: 'chapter.png' });
  assert.equal(focusShown.status, 200, JSON.stringify(focusShown.body));
  assert.notEqual((focusShown.body as { board: { id: string } }).board.id, mapBoardId);
});

test('sessions of a project share one board, each in an area of its own, even when they first show at once, and a session that disconnects makes its own', async () => {
  const { default: sharp } = await import('sharp');
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'project-board-'));
  const project = fs.mkdtempSync(path.join(fixture.tmpDir, 'project-shared-'));
  const callerOf = (id: string) => {
    const cwd = path.join(project, id);
    fs.mkdirSync(cwd);
    return { id, name: id, project, cwd };
  };
  const wiring = openWhiteboardWiring({ boardsRoot });
  const showFrom = async (caller: ReturnType<typeof callerOf>, fileName: string) => {
    fs.writeFileSync(path.join(caller.cwd, fileName), await sharp({ create: { width: 64, height: 32, channels: 3, background: '#38bdf8' } }).png().toBuffer());
    const shown = await wiring.handleAgent(caller, { sub: 'show', path: fileName });
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    return (shown.body as { board: { id: string } }).board.id;
  };
  const [first, second, third, fourth] = [callerOf('area-first'), callerOf('area-second'), callerOf('area-third'), callerOf('area-fourth')];

  const folderLinkedId = ((await wiring.handleAgent(first, { sub: 'new', title: 'folder linked' })).body as { board: { id: string } }).board.id;
  await wiring.handleAgent(first, { sub: 'put', board: folderLinkedId, ops: [{ op: 'board', link: 'design/board' }] });
  const hasLink = (await wiring.handleOperator.get(folderLinkedId)).board?.link === 'design/board';
  assert.ok(hasLink, 'the first board is linked to a folder');
  await wiring.forgetSession(first.id);

  const [sharedId, secondBoardId] = await Promise.all([showFrom(first, 'a.png'), showFrom(second, 'a.png')]);
  assert.equal(secondBoardId, sharedId);
  assert.notEqual(sharedId, folderLinkedId);
  for (const caller of [second, first, second]) assert.equal(await showFrom(caller, `${caller.id}-${crypto.randomUUID()}.png`), sharedId);
  await wiring.forgetSession(first.id);
  await wiring.forgetSession(second.id);
  const asked = await wiring.handleAgent(third, { sub: 'new', title: 'a board of its own' });
  assert.equal((asked.body as { board: { id: string } }).board.id, sharedId);
  assert.match(String((asked.body as { note: string }).note), /"at":\{"x":\d+,"y":-?\d+\}/);
  const askedOrigin = JSON.parse(/\{"x":[^}]+\}/.exec(String((asked.body as { note: string }).note))?.[0] ?? '{}') as { x: number; y: number };
  await showFrom(fourth, 'fourth.png');
  await wiring.handleAgent(third, { sub: 'put', board: sharedId, ops: z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'third-box', title: 'Third', width: 220, place: { at: askedOrigin } } }]) });

  const board = await wiring.boardOf(sharedId);
  assert.ok(board);
  const areaOf = (sessionId: string) => {
    const lefts = [...board.elements.values()].flatMap((element) => (element.kind === 'box' && element.media?.source?.from === 'file' && element.media.source.sessionId === sessionId && typeof element.place === 'object' ? [element.place.at.x] : []));
    assert.ok(lefts.length > 0, `${sessionId} has a card`);
    return { left: Math.min(...lefts), right: Math.max(...lefts) + 480 };
  };
  const areas = [areaOf(first.id), areaOf(second.id), { left: askedOrigin.x, right: askedOrigin.x + 220 }, areaOf(fourth.id)].sort((left, right) => left.left - right.left);
  for (const [index, area] of areas.slice(1).entries()) assert.ok(area.left >= (areas[index]?.right ?? Infinity), `areas do not overlap: ${JSON.stringify(areas)}`);

  assert.equal((await wiring.handleAgent(third, { sub: 'delete', board: sharedId })).status, 409, 'a session on a shared board cannot delete the work of the others');
  await wiring.handleAgent(third, { sub: 'disconnect', board: sharedId });
  const own = await wiring.handleAgent(third, { sub: 'new', title: 'third alone' });
  assert.notEqual((own.body as { board: { id: string } }).board.id, sharedId);
  assert.equal(await showFrom(callerOf('area-fifth'), 'fifth.png'), sharedId, 'a newer board of one session does not draw the next session off the board in use');
});

test('a file card is not shown again in place over an operator edit the change log cap dropped', async () => {
  const { default: sharp } = await import('sharp');
  const showerDir = fs.mkdtempSync(path.join(fixture.tmpDir, 'capped-shower-'));
  fs.writeFileSync(path.join(showerDir, 'login.png'), await sharp({ create: { width: 64, height: 32, channels: 3, background: '#38bdf8' } }).png().toBuffer());
  const wiring = openWhiteboardWiring({ boardsRoot: fs.mkdtempSync(path.join(fixture.tmpDir, 'capped-show-')) });
  const shower = { id: 'capped-show-agent', name: 'capped shower', project: showerDir, cwd: showerDir };
  const first = await wiring.handleAgent(shower, { sub: 'show', path: 'login.png' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const boardId = (first.body as { board: { id: string } }).board.id;
  await wiring.handleAgent(shower, { sub: 'get', board: boardId });
  assert.equal((await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'set', id: 'shown-1', fields: { title: 'operator retitled' } }]))).ok, true);
  const operatorBoxes = Array.from({ length: WHITEBOARD_LIMITS.logEntries }, (_, boxIndex) => ({ op: 'add', element: { kind: 'box', id: `operator-${boxIndex}`, title: `operator ${boxIndex}`, place: { at: { x: (boxIndex % 50) * 300, y: 100000 + Math.floor(boxIndex / 50) * 200 } } } }));
  assert.equal((await wiring.handleOperator.put(boardId, z.array(Op).parse(operatorBoxes))).ok, true);

  const reshown = await wiring.handleAgent(shower, { sub: 'show', path: 'login.png' });
  assert.equal(reshown.status, 409, JSON.stringify(reshown.body));
});

test('show puts each file on a board the session is connected to, creating one named after the first file title, placing a later card below the content with no operator view and in a free spot of the operator view lined up with a neighbour when one is open, updating the card of a file shown again in place, refusing an agent second card of that file, warning on wordy boxes, and numbering past an oversized shown id', async () => {
  const { default: sharp } = await import('sharp');
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'show-'));
  const showerDir = fs.mkdtempSync(path.join(fixture.tmpDir, 'shower-'));
  fs.writeFileSync(path.join(showerDir, 'login.png'), await sharp({ create: { width: 64, height: 32, channels: 3, background: '#38bdf8' } }).png().toBuffer());
  fs.writeFileSync(path.join(showerDir, 'report.html'), '<!doctype html><html><head><title>Weekly report</title></head><body>numbers</body></html>');
  const wiring = openWhiteboardWiring({ boardsRoot });
  const shower = { id: 'show-agent', name: 'checkout fix', project: showerDir, cwd: showerDir };

  const nearWithNoBoard = await wiring.handleAgent(shower, { sub: 'show', path: 'login.png', near: { of: 'ghost', side: 'right', gap: 60 } });
  assert.equal(nearWithNoBoard.status, 409, JSON.stringify(nearWithNoBoard.body));
  assert.deepEqual(wiring.snapshotMessage().boards, [], 'a refused show near leaves no board behind');
  const first = await wiring.handleAgent(shower, { sub: 'show', path: 'login.png', caption: 'login after fix' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const boardId = (first.body as { board: { id: string; title: string; connectedSessionIds: string[] } }).board.id;
  assert.deepEqual(wiring.snapshotMessage().boards.map(({ id, title, connectedSessionIds }) => ({ id, title, connectedSessionIds })), [{ id: boardId, title: 'login', connectedSessionIds: [shower.id] }]);

  const second = await wiring.handleAgent(shower, { sub: 'show', path: 'report.html' });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal((second.body as { board: { id: string } }).board.id, boardId);

  const read = await wiring.handleAgent(shower, { sub: 'get', board: boardId });
  const shownBoard = Board.parse((read.body as { board: unknown }).board);
  const { elements } = shownBoard;
  const firstCard = elements.get('shown-1');
  const secondCard = elements.get('shown-2');
  assert.ok(firstCard?.kind === 'box' && firstCard.shape === 'box' && secondCard?.kind === 'box' && secondCard.shape === 'box');
  assert.deepEqual([firstCard.title, firstCard.lines.map((line) => line.text), firstCard.borderless, firstCard.media?.kind, firstCard.media?.alt], ['login after fix', [], true, 'image', 'login after fix']);
  assert.deepEqual([secondCard.title, secondCard.media?.kind], ['Weekly report', 'page']);
  const drawnCards = layoutBoard(shownBoard).elements.filter((element) => element.kind === 'box');
  const drawnFirst = drawnCards.find((element) => element.id === 'shown-1');
  const drawnSecond = drawnCards.find((element) => element.id === 'shown-2');
  assert.ok(drawnFirst && drawnSecond && drawnSecond.y >= drawnFirst.y + drawnFirst.height + 60, JSON.stringify([drawnFirst, drawnSecond]));
  assert.equal(drawnSecond.x, drawnFirst.x, 'a card shown with no operator view lines up under the card before it');
  const sessionFrame = [...elements.values()].find((element) => element.kind === 'frame');
  assert.deepEqual(sessionFrame?.kind === 'frame' ? [sessionFrame.title, sessionFrame.contains] : null, ['checkout fix', ['shown-1', 'shown-2']], 'two cards one session shows sit in one frame titled after the session');
  assert.equal((await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'far-below', title: 'Far below', place: { at: { x: 40, y: 6000 } } } }]) })).status, 200);
  fs.writeFileSync(path.join(showerDir, 'checkout.png'), await sharp({ create: { width: 64, height: 32, channels: 3, background: '#22c55e' } }).png().toBuffer());
  assert.equal((await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'set', id: sessionFrame?.id ?? '', fields: { title: 'Renamed by operator' } }]))).ok, true);
  const showAfterOperatorFrameEdit = await wiring.handleAgent(shower, { sub: 'show', path: 'checkout.png' });
  assert.equal(showAfterOperatorFrameEdit.status, 200, `a frame the operator changed since the agent read never refuses a show: ${JSON.stringify(showAfterOperatorFrameEdit.body)}`);
  const anchoredBoard = Board.parse(((await wiring.handleAgent(shower, { sub: 'get', board: boardId })).body as { board: unknown }).board);
  const drawnAnchored = layoutBoard(anchoredBoard).elements.filter((element) => element.kind === 'box');
  const drawnThirdOwn = drawnAnchored.find((element) => element.id === 'shown-3');
  const drawnFarBelow = drawnAnchored.find((element) => element.id === 'far-below');
  const frameAfterOperatorEdit = [...anchoredBoard.elements.values()].find((element) => element.kind === 'frame');
  assert.deepEqual(frameAfterOperatorEdit?.kind === 'frame' ? [frameAfterOperatorEdit.title, frameAfterOperatorEdit.contains] : null, ['Renamed by operator', ['shown-1', 'shown-2']], 'show leaves a frame the operator changed unread as the operator left it');
  assert.ok(drawnThirdOwn && drawnFarBelow && drawnThirdOwn.y < drawnFarBelow.y && drawnThirdOwn.x === drawnSecond.x, `with no operator view a card lands beside the session's previous card, not below the board: ${JSON.stringify([drawnThirdOwn, drawnFarBelow])}`);
  assert.equal((await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'remove', id: 'shown-3' }, { op: 'remove', id: 'far-below' }]) })).status, 200);
  const operatorCrossings = Array.from({ length: 21 }, (_unused, index) => [
    { op: 'add', element: { kind: 'box', id: `operator-start-${index}`, title: 'Start', place: { at: { x: 6040, y: 234 + index * 400 } } } },
    { op: 'add', element: { kind: 'box', id: `operator-end-${index}`, title: 'End', place: { at: { x: 6350, y: 110 + index * 400 } } } },
    { op: 'add', element: { kind: 'wire', id: `operator-wire-${index}`, from: `operator-start-${index}`, to: `operator-end-${index}` } },
    { op: 'add', element: { kind: 'box', id: `operator-block-${index}`, title: 'Block', place: { at: { x: 6250, y: 110 + index * 400 } } } },
  ]).flat();
  assert.equal((await wiring.handleOperator.put(boardId, z.array(Op).parse(operatorCrossings))).ok, true);
  assert.equal((await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([
    { op: 'add', element: { kind: 'box', id: 'wire-start', title: 'Start', place: { at: { x: 3040, y: 234 } } } },
    { op: 'add', element: { kind: 'box', id: 'wire-end', title: 'End', place: { at: { x: 3350, y: 110 } } } },
    { op: 'add', element: { kind: 'wire', id: 'crossing', from: 'wire-start', to: 'wire-end' } },
  ]) })).status, 200);
  assert.equal((await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'in-the-way', title: 'In the way', place: { at: { x: 3250, y: 110 } } } }]) })).status, 200);
  const [layoutCheck] = await wiring.layoutChecksOf(shower.id);
  assert.ok(layoutCheck?.status === 'fail' && layoutCheck.outputTail.includes('wire crossing runs through box in-the-way'), `the board layout check fails on a warning naming an element the session wrote: ${JSON.stringify(layoutCheck)}`);
  const [checkAfterRestart] = await openWhiteboardWiring({ boardsRoot }).layoutChecksOf(shower.id);
  assert.ok(checkAfterRestart?.status === 'fail' && checkAfterRestart.outputTail.includes('wire crossing runs through box in-the-way'), `the board layout check still fails after a restart: ${JSON.stringify(checkAfterRestart)}`);
  assert.equal((await wiring.handleOperator.put(boardId, z.array(Op).parse(['crossing', 'wire-start', 'wire-end', 'in-the-way'].map((id) => ({ op: 'set', id, fields: id === 'crossing' ? { label: 'operator route' } : { title: `${id} by operator` } }))))).ok, true);
  const [checkAfterOperatorRewrite] = await wiring.layoutChecksOf(shower.id);
  assert.equal(checkAfterOperatorRewrite?.status, 'pass', `elements the operator wrote last no longer count against the session: ${JSON.stringify(checkAfterOperatorRewrite)}`);
  await wiring.handleAgent(shower, { sub: 'get', board: boardId });
  assert.equal((await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse(['crossing', 'wire-start', 'wire-end', 'in-the-way'].map((id) => ({ op: 'remove', id }))) })).status, 200);
  assert.equal((await wiring.handleOperator.put(boardId, z.array(Op).parse(operatorCrossings.flatMap((op) => (op.op === 'add' && op.element.kind === 'wire' ? [] : [{ op: 'remove', id: op.element.id }]))))).ok, true);

  const operatorView = { x: 3000, y: 2000, width: 1600, height: 960 };
  const planSteps = ['plan-a', 'plan-b', 'plan-c'].map((stepId) => ({ op: 'add', element: { kind: 'box', id: stepId, title: stepId, place: 'plan', step: { status: 'planned' } } }));
  assert.equal((await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([...planSteps, { op: 'add', element: { kind: 'box', id: 'in-view', title: 'Already here', place: { at: { x: 3100, y: 1700 } } } }]) })).status, 200);
  assert.equal((await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'add', element: { kind: 'stroke', id: 'operator-ink', points: [3500, 1700, 4000, 2000], width: 4 } }]))).ok, true);
  await wiring.tiles.view({ send: () => {} }, { boardId, view: operatorView, lod: 'full', scale: null, knownVersion: null });
  fs.writeFileSync(path.join(showerDir, 'chart.png'), await sharp({ create: { width: 40, height: 30, channels: 3, background: '#a3e635' } }).png().toBuffer());
  const inView = await wiring.handleAgent(shower, { sub: 'show', path: 'chart.png' });
  assert.equal(inView.status, 200, JSON.stringify(inView.body));
  const inViewBoard = (await wiring.handleOperator.get(boardId)).board;
  assert.ok(inViewBoard);
  const drawnInView = layoutBoard(inViewBoard).elements.filter((element) => element.kind === 'box');
  const drawnThird = drawnInView.find((element) => element.id === 'shown-3');
  assert.ok(drawnThird);
  assert.ok(drawnThird.x >= operatorView.x && drawnThird.y >= operatorView.y && drawnThird.x + drawnThird.width <= operatorView.x + operatorView.width && drawnThird.y + drawnThird.height <= operatorView.y + operatorView.height, JSON.stringify(drawnThird));
  const overlapsThird = (other: { x: number; y: number; width: number; height: number }) => other.x < drawnThird.x + drawnThird.width && drawnThird.x < other.x + other.width && other.y < drawnThird.y + drawnThird.height && drawnThird.y < other.y + other.height;
  const drawnInk = layoutBoard(inViewBoard).elements.find((element) => element.kind === 'stroke');
  assert.ok(drawnInk?.kind === 'stroke');
  const inkYs = drawnInk.points.filter((_, index) => index % 2 === 1);
  const inkXs = drawnInk.points.filter((_, index) => index % 2 === 0);
  const inkElement = inViewBoard.elements.get('operator-ink');
  assert.ok(inkElement?.kind === 'stroke');
  const inkHalfWidth = inkElement.width / 2;
  const inkBounds = { x: Math.min(...inkXs) - inkHalfWidth, y: Math.min(...inkYs) - inkHalfWidth, width: Math.max(...inkXs) - Math.min(...inkXs) + inkElement.width, height: Math.max(...inkYs) - Math.min(...inkYs) + inkElement.width };
  const drawnNeighbours = [...drawnInView.filter((element) => element.id !== 'shown-3' && element.x >= operatorView.x), inkBounds];
  assert.ok(drawnNeighbours.some((neighbour) => neighbour.y === drawnThird.y || neighbour.x === drawnThird.x), `shown-3 shares a top or left edge with a neighbour in view: ${JSON.stringify([drawnThird.x, drawnThird.y, drawnNeighbours])}`);
  assert.deepEqual([...drawnInView.filter((element) => element.id !== 'shown-3' && overlapsThird(element)).map((element) => element.id), ...(overlapsThird({ x: Math.min(...inkXs), y: Math.min(...inkYs), width: Math.max(...inkXs) - Math.min(...inkXs), height: Math.max(...inkYs) - Math.min(...inkYs) }) ? ['operator-ink'] : [])], []);
  await wiring.handleAgent(shower, { sub: 'get', board: boardId });
  assert.equal((await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'remove', id: 'shown-3' }, { op: 'remove', id: 'in-view' }, ...['plan-a', 'plan-b', 'plan-c', 'operator-ink'].map((removedId) => ({ op: 'remove', id: removedId }))]) })).status, 200);

  fs.writeFileSync(path.join(showerDir, 'login.png'), await sharp({ create: { width: 96, height: 32, channels: 3, background: '#f43f5e' } }).png().toBuffer());
  const reshown = await wiring.handleAgent(shower, { sub: 'show', path: 'login.png', caption: 'login after second fix' });
  assert.equal(reshown.status, 200, JSON.stringify(reshown.body));
  assert.match(String((reshown.body as { note: string }).note), /^updated login\.png in place in box shown-1 /);
  const reshownBoard = Board.parse(((await wiring.handleAgent(shower, { sub: 'get', board: boardId })).body as { board: unknown }).board);
  const reshownCard = reshownBoard.elements.get('shown-1');
  assert.ok(reshownCard?.kind === 'box');
  assert.deepEqual([reshownBoard.elements.size - 1, reshownCard.place, reshownCard.media?.width, reshownCard.title], [2, firstCard.place, 96, 'login after second fix']);
  assert.equal((await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'set', id: 'shown-1', fields: { lines: [{ text: 'check spacing' }] } }]) })).status, 200);
  assert.equal((await wiring.handleAgent(shower, { sub: 'show', path: 'login.png' })).status, 200);
  const uncaptionedCard = Board.parse(((await wiring.handleAgent(shower, { sub: 'get', board: boardId })).body as { board: unknown }).board).elements.get('shown-1');
  assert.ok(uncaptionedCard?.kind === 'box');
  assert.deepEqual([uncaptionedCard.title, uncaptionedCard.lines.map((line) => line.text)], ['login after second fix', ['check spacing']]);
  assert.equal((await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'set', id: 'shown-1', fields: { lines: [] } }]) })).status, 200);

  const shownNear = await wiring.handleAgent(shower, { sub: 'show', path: 'report.html', near: { of: 'shown-1', side: 'right', gap: 60 } });
  assert.equal(shownNear.status, 200, JSON.stringify(shownNear.body));
  const nearBoard = Board.parse(((await wiring.handleAgent(shower, { sub: 'get', board: boardId })).body as { board: unknown }).board);
  const drawnNear = layoutBoard(nearBoard).elements.filter((element) => element.kind === 'box');
  const drawnLogin = drawnNear.find((element) => element.id === 'shown-1');
  const drawnReport = drawnNear.find((element) => element.id === 'shown-2');
  assert.ok(drawnLogin && drawnReport);
  assert.equal(drawnReport.x, drawnLogin.x + drawnLogin.width + 60, 'show with near puts the card right of the named box');
  assert.ok(Math.abs(drawnReport.y + drawnReport.height / 2 - (drawnLogin.y + drawnLogin.height / 2)) <= 1, 'show with near centres the card on the named box side');

  const secondCopy = await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'login-copy', title: 'Login v2', media: reshownCard.media, place: { at: { x: 0, y: 600 } } } }]) });
  assert.equal(secondCopy.status, 409, JSON.stringify(secondCopy.body));
  assert.match(String((secondCopy.body as { error: string }).error), /box login-copy shows login\.png, which box shown-1 already shows/);

  const setCopy = await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'set-copy', title: 'Copy', place: { at: { x: 0, y: 600 } } } }, { op: 'set', id: 'set-copy', fields: { media: reshownCard.media } }]) });
  assert.equal(setCopy.status, 409, JSON.stringify(setCopy.body));
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(showerDir, 'login.png'), path.join(showerDir, 'alias.png'));
    const aliasShown = await wiring.handleAgent(shower, { sub: 'show', path: 'alias.png' });
    assert.match(String((aliasShown.body as { note: string }).note), /^updated alias\.png in place in box shown-1 /);
  }

  const replaced = await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'remove', id: 'shown-1' }, { op: 'add', element: { kind: 'box', id: 'shown-1', title: 'login.png', media: reshownCard.media, place: { at: reshownCard.place.at } } }]) });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));

  const proseLines = ['Purpose every checklist item names its enforcer', 'How a registry test scans each model call site', 'Why a later change cannot quietly drop an item'].map((text) => ({ text }));
  const prose = await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([
    { op: 'add', element: { kind: 'box', id: 'registry', title: 'Agent security registry', lines: proseLines, place: { at: { x: 0, y: 900 } } } },
  ]) });
  assert.equal(prose.status, 409, JSON.stringify(prose.body));
  assert.match(String((prose.body as { error: string }).error), /box registry holds 28 words; a card holds one idea in 24 words or fewer/);
  const systemDrawn = await wiring.putWithoutReadCheck(shower, boardId, z.array(Op).parse([
    { op: 'add', element: { kind: 'box', id: 'map-stamp', title: 'Map at ff5fe0f: failed', lines: proseLines, place: { at: { x: 0, y: 1800 } } } },
  ]));
  assert.equal(systemDrawn.status, 200, `Glimmervoid's own drawing, such as a code map stamp carrying a long failure reason, is not held to the agent card habit: ${JSON.stringify(systemDrawn.body)}`);
  const planned = await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([
    { op: 'add', element: { kind: 'box', id: 'registry-step', title: 'Agent security registry', lines: proseLines, step: {}, place: { at: { x: 0, y: 1500 } } } },
  ]) });
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  const unplanned = await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'set', id: 'registry-step', fields: { step: null } }]) });
  assert.equal(unplanned.status, 409, JSON.stringify(unplanned.body));
  const unspaced = await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([
    { op: 'add', element: { kind: 'box', id: 'unspaced', title: '代理安全注册表的目的与工作方式说明', lines: [{ text: '每个检查项都要指明负责执行它的测试或钩子以免遗漏' }, { text: '后来的修改不能悄悄删掉任何一项检查否则测试会失败并指出缺少的执行者' }], place: { at: { x: 0, y: 1200 } } } },
  ]) });
  assert.equal(unspaced.status, 409, JSON.stringify(unspaced.body));
  await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'remove', id: 'registry-step' }]) });

  const fiveLines = ['one', 'two', 'three', 'four', 'five'].map((text) => ({ text }));
  const wordy = await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse([
    { op: 'add', element: { kind: 'box', id: 'recap', title: 'Weekly report', lines: fiveLines, place: { at: { x: 0, y: 600 } } } },
    { op: 'add', element: { kind: 'box', id: 'risks', title: 'Risks', place: { at: { x: 300, y: 600 } } } },
    { op: 'add', element: { kind: 'box', id: 'next', title: 'Next', place: { at: { x: 600, y: 600 } } } },
  ]) });
  assert.equal(wordy.status, 200, JSON.stringify(wordy.body));
  const habitWarnings = ((wordy.body as { warnings?: string[] }).warnings ?? []).join('\n');
  assert.match(habitWarnings, /box recap repeats the title of box shown-2/);
  assert.match(habitWarnings, /this put adds 3 boxes of words/);
  await wiring.handleAgent(shower, { sub: 'put', board: boardId, ops: z.array(Op).parse(['recap', 'risks', 'next'].map((id) => ({ op: 'remove', id }))) });

  fs.writeFileSync(path.join(showerDir, 'signup.png'), await sharp({ create: { width: 64, height: 32, channels: 3, background: '#22c55e' } }).png().toBuffer());
  await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'shown-1000000000000000000000', title: 'Odd id', place: { at: { x: 0, y: 0 } } } }]));
  const pastOddId = await wiring.handleAgent(shower, { sub: 'show', path: 'signup.png' });
  assert.equal(pastOddId.status, 200, JSON.stringify(pastOddId.body));
  assert.match(String((pastOddId.body as { note: string }).note), /as box shown-3 /);
});

test('a spawned session shows and draws on the board of the session above it, which owns the board made when none has one, a linked card there follows the file in the spawned session worktree, and a spawned session with no board above it uses the board it connected to', async () => {
  const { default: sharp } = await import('sharp');
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'family-show-'));
  const childDir = fs.mkdtempSync(path.join(fixture.tmpDir, 'family-child-'));
  fs.writeFileSync(path.join(childDir, 'login.png'), await sharp({ create: { width: 64, height: 32, channels: 3, background: '#38bdf8' } }).png().toBuffer());
  const parentDir = fs.mkdtempSync(path.join(fixture.tmpDir, 'family-parent-'));
  const parentIdBySessionId = new Map([['child', 'parent'], ['grandchild', 'child'], ['orphan', null], ['loner', 'boardless-parent']]);
  const worktreeBySessionId = new Map([['parent', parentDir], ['child', childDir]]);
  const codeContextOf = (sessionId: string) => {
    const root = worktreeBySessionId.get(sessionId);
    return root ? { root, buildChangeMap: () => Promise.reject(new Error('no change map in this test')) } : null;
  };
  const wiring = openWhiteboardWiring({ boardsRoot, codeContextOf, parentIdOf: (sessionId) => parentIdBySessionId.get(sessionId) ?? null });
  const grandchild = { id: 'grandchild', name: 'grandchild', project: childDir, cwd: childDir };
  const child = { id: 'child', name: 'child', project: childDir, cwd: childDir };
  const orphan = { id: 'orphan', name: 'orphan', project: parentDir, cwd: childDir };

  const firstShow = await wiring.handleAgent(grandchild, { sub: 'show', path: 'login.png' });
  assert.equal(firstShow.status, 200, JSON.stringify(firstShow.body));
  const familyBoardId = (firstShow.body as { board: { id: string } }).board.id;
  assert.deepEqual(wiring.snapshotMessage().boards.map(({ id, connectedSessionIds }) => ({ id, connectedSessionIds: [...connectedSessionIds].sort() })), [{ id: familyBoardId, connectedSessionIds: ['grandchild', 'parent'] }], 'the board made for a spawned session belongs to the top session and the spawned session is on it');

  fs.writeFileSync(path.join(childDir, 'checkout.png'), await sharp({ create: { width: 64, height: 32, channels: 3, background: '#22c55e' } }).png().toBuffer());
  const childShow = await wiring.handleAgent(child, { sub: 'show', path: 'checkout.png' });
  assert.equal(childShow.status, 200, JSON.stringify(childShow.body));
  assert.equal((childShow.body as { board: { id: string } }).board.id, familyBoardId, 'a sibling in the same family shows on the same board');
  const childNew = await wiring.handleAgent(child, { sub: 'new', title: 'My own board' });
  assert.equal(childNew.status, 409);
  assert.match(String(childNew.body.ok ? '' : childNew.body.error), new RegExp(`the session that spawned this one is on board "login" \\(${familyBoardId}\\)`));

  fs.writeFileSync(path.join(childDir, 'notes.md'), '# Notes\n\nfirst\n');
  const linkedShow = await wiring.handleAgent(child, { sub: 'show', path: 'notes.md', link: true });
  assert.equal(linkedShow.status, 200, JSON.stringify(linkedShow.body));
  const linkedCardOf = async () => [...((await wiring.handleOperator.get(familyBoardId)).board?.elements.values() ?? [])].find((element) => element.kind === 'box' && element.media?.link?.path === 'notes.md');
  const linkedCard = await linkedCardOf();
  assert.equal(linkedCard?.kind === 'box' ? linkedCard.media?.link?.sessionId : null, 'child', 'the linked card on the parent board follows the file in the spawned session worktree');
  fs.writeFileSync(path.join(childDir, 'notes.md'), '# Notes\n\nedited by the child\n');
  const followedCard = await linkedCardOf();
  assert.notEqual(followedCard?.kind === 'box' ? followedCard.media?.asset : null, linkedCard?.kind === 'box' ? linkedCard.media?.asset : null, 'a read of the parent board takes the edit the spawned session made to its own file');
  const followSummariesFor = async (sessionId: string) => ((await wiring.handleAgent({ id: sessionId, name: sessionId, project: childDir, cwd: childDir }, { sub: 'get', board: familyBoardId })).body as { changes: { summary: string }[] }).changes.map(({ summary }) => summary).filter((summary) => summary.includes('Glimmervoid edited the document'));
  assert.equal((await followSummariesFor('parent')).length, 1, 'the session that owns the board hears the edit a spawned session made to its linked file');
  assert.deepEqual(await followSummariesFor('child'), [], 'the spawned session is not told of its own file edit');

  const orphanShow = await wiring.handleAgent(orphan, { sub: 'show', path: 'login.png' });
  const orphanBoardId = (orphanShow.body as { board: { id: string } }).board.id;
  assert.notEqual(orphanBoardId, familyBoardId, 'a session of another project keeps off this board');
  assert.equal(wiring.snapshotMessage().boards.length, 2);

  const loner = { id: 'loner', name: 'loner', project: childDir, cwd: childDir };
  assert.equal((await wiring.handleAgent(loner, { sub: 'connect', board: orphanBoardId })).status, 200);
  const lonerShow = await wiring.handleAgent(loner, { sub: 'show', path: 'checkout.png' });
  assert.equal((lonerShow.body as { board: { id: string } }).board.id, orphanBoardId, 'with no board above it a spawned session shows on the board it connected to');
});

test('a shown page brings the files it refers to by relative path, served beside it, and the reply names each local file that did not load', { skip: process.platform === 'win32' }, async () => {
  const plannerDir = path.join(fixture.tmpDir, PLANNER_ID);
  const pageDir = path.join(plannerDir, 'evidence');
  fs.mkdirSync(path.join(pageDir, 'shots'), { recursive: true });
  fs.mkdirSync(path.join(pageDir, 'fonts'), { recursive: true });
  const shotBytes = Buffer.from('not really a png, bytes are bytes');
  fs.writeFileSync(path.join(pageDir, 'shots', 'before.png'), shotBytes);
  fs.writeFileSync(path.join(pageDir, 'fonts', 'mono.woff2'), 'font bytes');
  fs.writeFileSync(path.join(pageDir, 'style.css'), 'body { font-family: m; } @font-face { font-family: m; src: url("fonts/mono.woff2"); }');
  fs.writeFileSync(path.join(pageDir, 'app.js'), "import { shout } from './lib.js';\nshout();");
  fs.writeFileSync(path.join(pageDir, 'lib.js'), 'export function shout() {}');
  fs.writeFileSync(path.join(pageDir, 'notes.html'), '<!doctype html><p>notes</p>');
  fs.writeFileSync(path.join(pageDir, 'index.html'), '<!doctype html><p>a sibling index</p>');
  fs.writeFileSync(path.join(plannerDir, 'outside.png'), 'outside bytes');
  fs.symlinkSync(path.join(plannerDir, 'outside.png'), path.join(pageDir, 'linked-out.png'));
  fs.writeFileSync(path.join(pageDir, 'report.html'), '<!doctype html><html><head><title>Before and after</title><link rel="stylesheet" href="style.css"><script type="module" src="app.js"></script></head><body><img src="shots/before.png?v=2"><img src="../outside.png"><img src="linked-out.png"><img src="missing.png"><img src="/abs.png"><img src="https://example.com/remote.png"><a href="notes.html">notes</a><a href="index.html">index</a></body></html>');

  const shown = await whiteboard(PLANNER_ID, { sub: 'show', path: 'evidence/report.html' });
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  const note = String(shown.body.note);
  assert.match(note, /5 local files the page refers to do not load: \.\.\/outside\.png in report\.html \(outside the page folder\), linked-out\.png in report\.html \(outside the page folder\), missing\.png in report\.html \(missing\), \/abs\.png in report\.html \(an absolute path, which leaves the page folder\), index\.html in report\.html \(named index\.html/);
  assert.doesNotMatch(note, /remote\.png|before\.png|lib\.js/);
  const board = (shown.body as { board: { id: string } }).board.id;
  const { board: shownBoard } = await boardOf(PLANNER_ID, board);
  const shownBoxId = /as box (\S+) /.exec(note)?.[1] ?? '';
  const pageMedia = shownBoard.elements[shownBoxId]?.media as { kind: string; asset: string } | undefined;
  assert.equal(pageMedia?.kind, 'page');

  const opened = await fetch(`${running().base}/frames/open/whiteboards/pages/${pageMedia.asset}/index.html?tuned=1`, { redirect: 'manual' });
  assert.equal(opened.status, 302);
  const keyedPagePath = String(opened.headers.get('location'));
  assert.match(keyedPagePath, new RegExp(`^/frames/[0-9a-f]{64}/whiteboards/pages/${pageMedia.asset}/index\\.html\\?tuned=1$`));
  const keyedPageBase = `${running().base}${keyedPagePath.replace(/index\.html\?tuned=1$/, '')}`;
  const pageUrl = (memberPath: string) => `${keyedPageBase}${memberPath}`;
  assert.equal((await fetch(pageUrl('shots/before.png').replace(/\/frames\/[0-9a-f]{64}\//, `/frames/${'0'.repeat(64)}/`))).status, 404, 'a wrong key serves nothing');
  const servedPage = await fetch(pageUrl('index.html'));
  assert.equal(servedPage.status, 200);
  assert.equal(servedPage.headers.get('content-disposition'), null);
  const namedPage = await fetch(`${pageUrl('index.html')}?tuned=1&name=${encodeURIComponent('Before and after.html')}`);
  assert.equal(namedPage.headers.get('content-disposition'), `inline; filename="Before and after.html"; filename*=UTF-8''Before%20and%20after.html`);
  assert.match(String(servedPage.headers.get('content-security-policy')), /^sandbox allow-scripts/);
  const servedPageHtml = await servedPage.text();
  assert.ok(servedPageHtml.includes(`<img src="data:image/png;base64,${shotBytes.toString('base64')}">`), 'a bundled file rides inside the page, so no proxy cookie is needed to load it');
  assert.ok(servedPageHtml.includes('<a href="notes.html">'), 'a page the shown page links to stays a navigation');
  const servedShot = await fetch(pageUrl('shots/before.png'));
  assert.deepEqual([servedShot.status, servedShot.headers.get('content-type'), servedShot.headers.get('content-security-policy')], [200, 'image/png', "default-src 'none'; sandbox"]);
  assert.deepEqual(Buffer.from(await servedShot.arrayBuffer()), shotBytes);
  const servedModule = await fetch(pageUrl('lib.js'), { headers: { origin: 'null' } });
  assert.deepEqual([servedModule.status, servedModule.headers.get('content-type'), servedModule.headers.get('access-control-allow-origin')], [200, 'text/javascript; charset=utf-8', 'null']);
  assert.equal((await fetch(pageUrl('fonts/mono.woff2'))).status, 200, 'a font a referenced stylesheet loads is bundled too');
  assert.equal((await fetch(pageUrl('linked-out.png'))).status, 404);
  const servedSubPage = await fetch(pageUrl('notes.html'));
  assert.match(String(servedSubPage.headers.get('content-security-policy')), /^sandbox allow-scripts/, 'a page the shown page links to runs as a page, not as inert media');
  assert.equal((await fetch(pageUrl('report.html'))).status, 404);
});

test('a linked page keeps its bundle on each read, follows edits to a file it refers to with no read, and still shows when one of them cannot be read', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'linked-page-'));
  const worktree = path.join(boardsRoot, 'worktree');
  fs.mkdirSync(path.join(worktree, 'report'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'report', 'shot.png'), 'first shot');
  fs.writeFileSync(path.join(worktree, 'report', 'locked.png'), 'locked shot');
  fs.chmodSync(path.join(worktree, 'report', 'locked.png'), 0o000);
  const pageText = '<!doctype html><html><body><img src="shot.png"><img src="locked.png"></body></html>';
  fs.writeFileSync(path.join(worktree, 'report', 'page.html'), pageText);
  const wiring = openWhiteboardWiring({ boardsRoot, codeContextOf: () => ({ root: worktree, buildChangeMap: () => Promise.reject(new Error('no change map in this test')) }) });
  const linker = { id: 'link-page-agent', name: 'linker', project: worktree, cwd: worktree };

  const shown = await wiring.handleAgent(linker, { sub: 'show', path: 'report/page.html', link: true });
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  assert.match(String((shown.body as { note: string }).note), /locked\.png in page\.html \(not readable\)/);
  const boardId = (shown.body as { board: { id: string } }).board.id;
  const linkedMediaOf = async () => {
    const card = (await wiring.handleOperator.get(boardId)).board?.elements.get('shown-1');
    return card?.kind === 'box' ? card.media : null;
  };
  const shownAsset = (await linkedMediaOf())?.asset;
  const pageFileHash = crypto.createHash('sha256').update(pageText).digest('hex');
  assert.notEqual(shownAsset, pageFileHash);
  const versionAfterRead = (await wiring.handleOperator.get(boardId)).board?.version;
  assert.equal((await linkedMediaOf())?.asset, shownAsset);
  assert.equal((await wiring.handleOperator.get(boardId)).board?.version, versionAfterRead, 'an unchanged linked page is in sync, so a read writes nothing');

  fs.writeFileSync(path.join(worktree, 'report', 'shot.png'), 'second shot');
  const followed = await linkedMediaOf();
  assert.notEqual(followed?.asset, shownAsset);
  assert.notEqual(followed?.asset, pageFileHash);
  assert.equal(followed?.link?.syncedHash, followed?.asset);

  fs.writeFileSync(path.join(worktree, 'report', 'shot.png'), 'third shot');
  const unreadMediaOf = async () => {
    const card = (await wiring.boardOf(boardId))?.elements.get('shown-1');
    return card?.kind === 'box' ? card.media : null;
  };
  const followDeadline = Date.now() + 5000;
  while ((await unreadMediaOf())?.asset === followed?.asset && Date.now() < followDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.notEqual((await unreadMediaOf())?.asset, followed?.asset, 'an edit reaches the card while nobody reads the board');

  fs.writeFileSync(path.join(worktree, 'report', 'page.html'), `${pageText}<img src="gone.png">`);
  const resynced = await wiring.handleAgent(linker, { sub: 'get', board: boardId, review: true });
  const resyncedLinkStates = (resynced.body as { review: { linkStates: { text: string }[] } }).review.linkStates;
  assert.match(resyncedLinkStates[0]?.text ?? '', /gone\.png in page\.html \(missing\)/, 'a page edit that breaks a reference is reported on the read that follows it');
  fs.chmodSync(path.join(worktree, 'report', 'locked.png'), 0o600);
  wiring.stopFollowingLinkedFolders();
});

test('a linked page follows live an edit in a subfolder it loads from, a rebuilt out folder, and a server restart', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'linked-live-'));
  const worktree = path.join(boardsRoot, 'worktree');
  const outFolder = path.join(worktree, 'out');
  const writeBuild = (scriptText: string) => {
    fs.mkdirSync(path.join(outFolder, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(outFolder, 'assets', 'app.js'), scriptText);
    fs.writeFileSync(path.join(outFolder, 'page.html'), '<!doctype html><html><body><script type="module" src="./assets/app.js"></script></body></html>');
  };
  writeBuild('document.body.append("first");');
  const codeContextOf = () => ({ root: worktree, buildChangeMap: () => Promise.reject(new Error('no change map in this test')) });
  const linker = { id: 'link-live-agent', name: 'linker', project: worktree, cwd: worktree };
  const firstWiring = openWhiteboardWiring({ boardsRoot, codeContextOf });
  const shown = await firstWiring.handleAgent(linker, { sub: 'show', path: 'out/page.html', link: true });
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  const boardId = (shown.body as { board: { id: string } }).board.id;
  const assetOf = async (wiring: typeof firstWiring) => {
    const card = (await wiring.boardOf(boardId))?.elements.get('shown-1');
    return card?.kind === 'box' ? card.media?.asset : undefined;
  };
  const followedLive = async (wiring: typeof firstWiring, previousAsset: string | undefined, label: string) => {
    await waitFor(async () => (await assetOf(wiring)) !== previousAsset, label, 15_000);
    return assetOf(wiring);
  };

  await firstWiring.handleOperator.get(boardId);
  const shownAsset = await assetOf(firstWiring);
  writeBuild('document.body.append("second");');
  const afterSubfolderEdit = await followedLive(firstWiring, shownAsset, 'an edit to a script under assets/ reaches the card with no read');
  assert.notEqual(afterSubfolderEdit, shownAsset, 'an edit to a script under assets/ reaches the card with no read');

  fs.rmSync(outFolder, { recursive: true });
  await new Promise((resolve) => setTimeout(resolve, 600));
  writeBuild('document.body.append("third");');
  const afterRebuild = await followedLive(firstWiring, afterSubfolderEdit, 'a deleted and rebuilt out folder is followed');
  assert.notEqual(afterRebuild, afterSubfolderEdit, 'a deleted and rebuilt out folder is followed');
  writeBuild('document.body.append("fourth");');
  const afterSecondRebuildEdit = await followedLive(firstWiring, afterRebuild, 'the rebuilt folder keeps being followed');
  assert.notEqual(afterSecondRebuildEdit, afterRebuild, 'the rebuilt folder keeps being followed');
  firstWiring.stopFollowingLinkedFolders();

  const restartedWiring = await restartWhiteboardWiring(firstWiring, { boardsRoot, codeContextOf });
  await restartedWiring.followLinkedFolders();
  writeBuild('document.body.append("fifth");');
  const afterRestart = await followedLive(restartedWiring, afterSecondRebuildEdit, 'a restarted server follows linked cards with no read');
  assert.notEqual(afterRestart, afterSecondRebuildEdit, 'a restarted server follows linked cards with no read');
  restartedWiring.stopFollowingLinkedFolders();
});

test('a linked card follows its file in the code session worktree on each read, writes it on an operator save unless either side moved, refuses a path outside it, and keeps its last text with the reason once the file or session is gone', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'linked-'));
  const worktree = path.join(boardsRoot, 'worktree');
  fs.mkdirSync(path.join(worktree, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'docs', 'plan.md'), '# Plan\n\nfirst draft\n', 'utf8');
  fs.writeFileSync(path.join(boardsRoot, 'outside.md'), '# Outside\n', 'utf8');
  const liveSessionIds = new Set(['link-agent']);
  const wiring = openWhiteboardWiring({ boardsRoot, codeContextOf: (sessionId) => (liveSessionIds.has(sessionId) ? { root: worktree, buildChangeMap: () => Promise.reject(new Error('no change map in this test')) } : null) });
  const linker = { id: 'link-agent', name: 'linker', project: worktree, cwd: worktree };

  const shown = await wiring.handleAgent(linker, { sub: 'show', path: 'docs/plan.md', link: true });
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  assert.match(String((shown.body as { note: string }).note), /linked to docs\/plan\.md/);
  const boardId = (shown.body as { board: { id: string } }).board.id;
  const linkedMediaOf = async () => {
    const card = (await wiring.handleOperator.get(boardId)).board?.elements.get('shown-1');
    return card?.kind === 'box' ? card.media : null;
  };
  assert.equal((await linkedMediaOf())?.link?.path, 'docs/plan.md');

  fs.writeFileSync(path.join(worktree, 'docs', 'plan.md'), '# Plan\n\nsecond draft\n', 'utf8');
  const followed = await wiring.handleAgent(linker, { sub: 'doc', board: boardId, box: 'shown-1' });
  assert.equal((followed.body as { text: string }).text, '# Plan\n\nsecond draft\n');
  const followedMedia = await linkedMediaOf();
  assert.equal(followedMedia?.link?.syncedHash, followedMedia?.asset);

  const outside = await wiring.handleAgent(linker, { sub: 'show', path: '../outside.md', link: true });
  assert.equal(outside.status, 409, JSON.stringify(outside.body));
  const climbing = await wiring.handleAgent(linker, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'set', id: 'shown-1', fields: { media: { ...followedMedia, link: { path: '../outside.md', syncedHash: null } } } }]) });
  assert.equal(climbing.status, 400, JSON.stringify(climbing.body));
  const { default: sharp } = await import('sharp');
  fs.writeFileSync(path.join(worktree, 'shot.png'), await sharp({ create: { width: 4, height: 4, channels: 3, background: '#c084fc' } }).png().toBuffer());
  const attachedShot = await wiring.handleAgent(linker, { sub: 'attach', path: 'shot.png' });
  const shotMedia = BoxMedia.parse('media' in attachedShot.body ? attachedShot.body.media : null);
  const relabeledAsImage = await wiring.handleAgent(linker, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'set', id: 'shown-1', fields: { media: { ...shotMedia, link: followedMedia?.link } } }]) });
  assert.equal(relabeledAsImage.status, 400, JSON.stringify(relabeledAsImage.body));

  const planPath = path.join(worktree, 'docs', 'plan.md');
  const saved = await wiring.handleOperator.saveLinkedDoc(boardId, 'shown-1', '# Plan\n\nedited on the board\n', followedMedia?.asset ?? '');
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(fs.readFileSync(planPath, 'utf8'), '# Plan\n\nedited on the board\n');
  const savedMedia = await linkedMediaOf();
  assert.equal(savedMedia?.asset, saved.savedMedia?.asset);
  assert.equal(savedMedia?.link?.syncedHash, savedMedia?.asset);
  const staleSave = await wiring.handleOperator.saveLinkedDoc(boardId, 'shown-1', '# Plan\n\nfrom a stale editor\n', followedMedia?.asset ?? '');
  assert.deepEqual([staleSave.ok, staleSave.isConflict], [false, true]);
  const svgLedSave = await wiring.handleOperator.saveLinkedDoc(boardId, 'shown-1', '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n\n# Plan\n', savedMedia?.asset ?? '');
  assert.equal(svgLedSave.ok, false);
  assert.equal(fs.readFileSync(planPath, 'utf8'), '# Plan\n\nedited on the board\n');

  fs.writeFileSync(planPath, '# Plan\n\nedited by the agent\n', 'utf8');
  const behindSave = await wiring.handleOperator.saveLinkedDoc(boardId, 'shown-1', '# Plan\n\nfrom the editor\n', savedMedia?.asset ?? '');
  assert.deepEqual([behindSave.ok, behindSave.isConflict], [false, true]);
  const queried = await wiring.handleAgent(linker, { sub: 'query', board: boardId, ids: ['shown-1'] });
  assert.ok(!JSON.stringify(queried.body).includes(savedMedia?.asset ?? ''), 'a save refused for a file change pulls the file into the card, so the editor reload shows it');
  fs.writeFileSync(planPath, '# Plan\n\nedited on the board\n', 'utf8');
  await wiring.handleOperator.get(boardId);

  const undone = await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'set', id: 'shown-1', fields: { media: followedMedia } }]));
  assert.equal(undone.ok, true, JSON.stringify(undone));
  const undoneReview = (await wiring.handleOperator.review(boardId)).review;
  assert.deepEqual(undoneReview?.linkStates.map(({ state, text }) => [state, text]), [['card-ahead', 'Not saved to file']]);
  assert.equal(fs.readFileSync(planPath, 'utf8'), '# Plan\n\nedited on the board\n');

  fs.writeFileSync(planPath, '# Plan\n\nedited in the repo\n', 'utf8');
  const divergedSave = await wiring.handleOperator.saveLinkedDoc(boardId, 'shown-1', '# Plan\n\nboard wins\n', followedMedia?.asset ?? '');
  assert.deepEqual([divergedSave.ok, divergedSave.isConflict], [false, true]);
  assert.equal(fs.readFileSync(planPath, 'utf8'), '# Plan\n\nedited in the repo\n');

  fs.rmSync(path.join(worktree, 'docs', 'plan.md'));
  const missingReview = (await wiring.handleOperator.review(boardId)).review;
  assert.deepEqual(missingReview?.linkStates, [{ boxId: 'shown-1', state: 'broken', text: 'File missing in the code session worktree' }]);
  const keptText = await wiring.handleAgent(linker, { sub: 'doc', board: boardId, box: 'shown-1' });
  assert.equal((keptText.body as { text: string }).text, '# Plan\n\nsecond draft\n');

  liveSessionIds.clear();
  const goneReview = (await wiring.handleOperator.review(boardId)).review;
  assert.deepEqual(goneReview?.linkStates.map(({ state, text }) => [state, text]), [['broken', 'The board code session is not running, so the linked file cannot be read']]);

  const linkedElements = copyOfElements((await wiring.handleOperator.get(boardId)).board?.elements ?? assert.fail('the board is readable'));
  assert.ok(boardIndexOf(linkedElements).linkedBoxIds.has('shown-1'));
  dropElement(linkedElements, 'shown-1');
  assert.equal(boardIndexOf(linkedElements).linkedBoxIds.has('shown-1'), false, 'a removed linked card leaves the linked-box index');
});

test('an agent links a CSV or TSV sheet from its worktree and reads it back verbatim, an operator save writes the file unless it moved, and the card follows the file until it outgrows the sheet cap', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'linked-sheet-'));
  const worktree = path.join(boardsRoot, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  const budgetPath = path.join(worktree, 'budget.csv');
  const quotedCsv = 'team,"note, with comma",q1\r\ninfra,"said ""hi""",1200\r\n';
  fs.writeFileSync(budgetPath, quotedCsv, 'utf8');
  fs.writeFileSync(path.join(worktree, 'scores.tsv'), 'name\tscore\nada\t9\n', 'utf8');
  const wiring = openWhiteboardWiring({ boardsRoot, codeContextOf: () => ({ root: worktree, buildChangeMap: () => Promise.reject(new Error('no change map in this test')) }) });
  const linker = { id: 'sheet-agent', name: 'linker', project: worktree, cwd: worktree };

  const shown = await wiring.handleAgent(linker, { sub: 'show', path: 'budget.csv', link: true });
  assert.equal(shown.status, 200, JSON.stringify(shown.body));
  const boardId = (shown.body as { board: { id: string } }).board.id;
  const cardMedia = async (boxId: string) => {
    const card = (await wiring.handleOperator.get(boardId)).board?.elements.get(boxId);
    return card?.kind === 'box' ? card.media : null;
  };
  const shownMedia = await cardMedia('shown-1');
  assert.deepEqual([shownMedia?.kind, shownMedia?.mime, shownMedia?.link?.path], ['sheet', 'text/csv', 'budget.csv']);
  const read = await wiring.handleAgent(linker, { sub: 'doc', board: boardId, box: 'shown-1' });
  assert.equal((read.body as { text: string }).text, quotedCsv);

  const tsvShown = await wiring.handleAgent(linker, { sub: 'show', path: 'scores.tsv', link: true });
  assert.equal(tsvShown.status, 200, JSON.stringify(tsvShown.body));
  assert.equal((await cardMedia('shown-2'))?.mime, 'text/tab-separated-values');

  fs.writeFileSync(budgetPath, 'team,q1\ninfra,1300\n', 'utf8');
  const followed = await wiring.handleAgent(linker, { sub: 'doc', board: boardId, box: 'shown-1' });
  assert.equal((followed.body as { text: string }).text, 'team,q1\ninfra,1300\n');

  const workbook = workbookUtils.book_new();
  workbookUtils.book_append_sheet(workbook, workbookUtils.aoa_to_sheet([['team', 'q1'], ['Platform, core', 900]]), 'Budget');
  workbookUtils.book_append_sheet(workbook, workbookUtils.aoa_to_sheet([['note'], ['ship it']]), 'Notes');
  const workbookBytes: unknown = writeWorkbook(workbook, { type: 'buffer', bookType: 'xlsx' });
  assert.ok(Buffer.isBuffer(workbookBytes));
  fs.writeFileSync(path.join(worktree, 'book.xlsx'), workbookBytes);
  const bookShown = await wiring.handleAgent(linker, { sub: 'show', path: 'book.xlsx', link: true });
  assert.equal(bookShown.status, 200, JSON.stringify(bookShown.body));
  const bookMedia = await cardMedia('shown-3');
  assert.ok(bookMedia);
  assert.deepEqual([bookMedia.kind, bookMedia.sheets, bookMedia.link?.path], ['sheet', ['Budget', 'Notes'], 'book.xlsx']);
  const bookRead = await wiring.handleAgent(linker, { sub: 'doc', board: boardId, box: 'shown-3' });
  assert.equal((bookRead.body as { text: string }).text, '## Budget\n\nteam,q1\n"Platform, core",900\n\n## Notes\n\nnote\nship it', 'an agent reads each sheet of a workbook as CSV under its name');
  assert.deepEqual([0, 1, 2].map((sheetIndex) => wiring.assets.servableOf(`${bookMedia.asset}.sheet${sheetIndex}.csv`) !== null), [true, true, false]);
  const bookSave = await wiring.handleOperator.saveLinkedDoc(boardId, 'shown-3', 'team,q1\n', bookMedia.asset);
  assert.deepEqual([bookSave.ok, fs.readFileSync(path.join(worktree, 'book.xlsx')).equals(workbookBytes)], [false, true], 'a workbook is read-only: a save is refused and the file is untouched');
  const restartedForBook = openWhiteboardWiring({ boardsRoot });
  await restartedForBook.loaded;
  assert.equal(restartedForBook.assets.mismatchOf(bookMedia), null, 'a workbook keeps its sheet names across a restart');
  fs.writeFileSync(path.join(worktree, 'broken.xlsx'), Buffer.concat([workbookBytes.subarray(0, 4), Buffer.from('not a workbook')]));
  const brokenBook = await wiring.assets.ingestFile(path.join(worktree, 'broken.xlsx'));
  assert.deepEqual([brokenBook.ok, !brokenBook.ok && brokenBook.status], [false, 415]);
  fs.writeFileSync(path.join(worktree, 'bomb.xlsx'), zipOfOneEntry('xl/worksheets/sheet1.xml', Buffer.alloc(BOARD_WORKBOOK_UNPACKED_CAP_BYTES + 1024 * 1024, 0x20)));
  const bombBook = await wiring.assets.ingestFile(path.join(worktree, 'bomb.xlsx'));
  assert.deepEqual([bombBook.ok, !bombBook.ok && bombBook.status], [false, 413], 'a workbook that unpacks past its budget is refused before it is parsed');
  fs.writeFileSync(path.join(worktree, 'talk.pptx'), zipOfOneEntry('ppt/presentation.xml', Buffer.from('<p:presentation/>')));
  const deckShown = await wiring.handleAgent(linker, { sub: 'show', path: 'talk.pptx' });
  assert.equal(deckShown.status, 200, JSON.stringify(deckShown.body));
  const deckMedia = await cardMedia('shown-4');
  assert.deepEqual([deckMedia?.kind, deckMedia?.mime, deckMedia?.width, deckMedia?.height], ['deck', BOARD_DECK_MIME, 960, 540], 'a PowerPoint file goes on the board as a 16:9 deck card');
  assert.notEqual(deckMedia && wiring.assets.servableOf(`${deckMedia.asset}.pptx`), null, 'the board serves the original deck for the viewer and its download');
  fs.writeFileSync(path.join(worktree, 'broken.pptx'), Buffer.from('not a deck'));
  const brokenDeck = await wiring.assets.ingestFile(path.join(worktree, 'broken.pptx'));
  assert.deepEqual([brokenDeck.ok, !brokenDeck.ok && brokenDeck.status], [false, 415], 'a .pptx that is not a ZIP is refused');

  const sameBytesPaths = ['same.md', 'same.csv', 'same.tsv'].map((name) => path.join(worktree, name));
  for (const sameBytesPath of sameBytesPaths) fs.writeFileSync(sameBytesPath, 'name,qty\nbolt,4\n', 'utf8');
  const sameBytes = await Promise.all(sameBytesPaths.map((sameBytesPath) => wiring.assets.ingestFile(sameBytesPath)));
  assert.deepEqual(sameBytes.map((stored) => stored.ok && [stored.media.kind, stored.media.mime]), [['doc', 'text/markdown'], ['sheet', 'text/csv'], ['sheet', 'text/tab-separated-values']], 'files with the same bytes each keep the format their own name gives them');
  for (const stored of sameBytes) assert.equal(stored.ok && wiring.assets.mismatchOf(stored.media), null);
  const byteOrderMark = String.fromCharCode(0xfeff);
  const markedSheet = parseSheetText(`${byteOrderMark}ref,ftype\r\nbolt,4\r\n`, ',');
  assert.equal(serializeEditedSheet(markedSheet, [['ref', 'ftype'], ['bolt', '5']]), `${byteOrderMark}ref,ftype\r\nbolt,5\r\n`, 'a save keeps the byte order mark Excel writes');
  const videoLikeHeader = decideShownKind(Buffer.from('ref,ftype\n1,video\n'), 'data.csv');
  assert.equal(videoLikeHeader.ok && videoLikeHeader.kind, 'sheet', 'a CSV whose header reads like a video signature is still a sheet');
  const syncedMedia = await cardMedia('shown-1');
  const saved = await wiring.handleOperator.saveLinkedDoc(boardId, 'shown-1', 'team,q1\ninfra,1400\n', syncedMedia?.asset ?? '');
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(fs.readFileSync(budgetPath, 'utf8'), 'team,q1\ninfra,1400\n');
  fs.writeFileSync(budgetPath, 'team,q1\ninfra,1500\n', 'utf8');
  const behindSave = await wiring.handleOperator.saveLinkedDoc(boardId, 'shown-1', 'team,q1\ninfra,1600\n', saved.savedMedia?.asset ?? '');
  assert.deepEqual([behindSave.ok, behindSave.isConflict], [false, true]);
  assert.equal(fs.readFileSync(budgetPath, 'utf8'), 'team,q1\ninfra,1500\n');

  fs.writeFileSync(budgetPath, `team,q1\n${'x,1\n'.repeat(BOARD_SHEET_CAP_BYTES / 4 + 1)}`, 'utf8');
  const review = (await wiring.handleOperator.review(boardId)).review;
  assert.deepEqual(review?.linkStates.map(({ boxId, state, text }) => [boxId, state, text]), [['shown-1', 'broken', `The linked file is over ${BOARD_SHEET_CAP_BYTES / 1024} KiB`]]);
});

test('a board show creates is renamed once by the title lane, never over a rename the operator made first', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'show-named-'));
  const showerDir = fs.mkdtempSync(path.join(fixture.tmpDir, 'show-named-shower-'));
  fs.writeFileSync(path.join(showerDir, 'report.html'), '<!doctype html><html><head><title>Weekly report</title></head><body>numbers</body></html>');
  const lanePrompts: string[] = [];
  const pendingNamings: Promise<void>[] = [];
  const refiner = createTaskTitleRefiner({
    getConfig: () => ({}),
    spawnLane: async ({ cwd }) => {
      lanePrompts.push(fs.readFileSync(path.join(cwd, 'task-title-prompt.txt'), 'utf8'));
      fs.writeFileSync(path.join(cwd, 'task-title-result.json'), JSON.stringify({ title: 'Revenue dashboard draft' }));
    },
    retitleBoard: (boardId, provisionalTitle, title, namedForSessionId) => wiring.retitleProvisionalBoard(boardId, provisionalTitle, title, namedForSessionId),
  });
  const wiring = openWhiteboardWiring({
    boardsRoot,
    parentIdOf: (sessionId) => (sessionId === 'named-agent' ? 'named-parent' : null),
    onBoardNamedProvisionally: (naming) => pendingNamings.push(refiner.nameBoard({ ...naming, sessionName: 'checkout fix', taskTitle: 'Chart the numbers' })),
  });
  const shower = { id: 'named-agent', name: 'checkout fix', project: showerDir, cwd: showerDir };
  const titleOf = (boardId: string) => wiring.snapshotMessage().boards.find((board) => board.id === boardId)?.title;

  const shown = await wiring.handleAgent(shower, { sub: 'show', path: 'report.html' });
  const boardId = (shown.body as { board: { id: string } }).board.id;
  await Promise.all(pendingNamings);
  assert.match(lanePrompts[0], /"Weekly report"/);
  assert.match(lanePrompts[0], /"checkout fix"/);
  assert.equal(titleOf(boardId), 'Revenue dashboard draft');
  const queuedBySessionId = wiring.snapshotMessage().boards.find((board) => board.id === boardId)?.queuedBySessionId;
  assert.deepEqual(queuedBySessionId, { 'named-parent': 0, [shower.id]: 0 }, 'only operator edits count as queued');
  assert.equal(wiring.takeBoardNotice(shower.id, null), null);

  await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'board', title: 'Mine' }]));
  assert.equal(await wiring.retitleProvisionalBoard(boardId, 'Revenue dashboard draft', 'Late lane title', shower.id), false);
  assert.equal(titleOf(boardId), 'Mine');
  await refiner.stop();
});

test('an agent reads operator ink as bounds and may remove it, but is refused drawing or changing a stroke', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'ink-'));
  const wiring = openWhiteboardWiring({ boardsRoot });
  const agent = { id: 'ink-agent', name: 'ink agent', project: boardsRoot };
  const created = await wiring.handleAgent(agent, { sub: 'new', title: 'Ink' });
  const boardId = (created.body as { board: { id: string } }).board.id;
  await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'add', element: { kind: 'stroke', id: 'ink', points: [40, 60, 140, 60, 140, 160], width: 4 } }]));

  const read = await wiring.handleAgent(agent, { sub: 'get', board: boardId });
  const elements = (read.body as { elements?: unknown[] }).elements;
  assert.deepEqual(elements, [{ kind: 'stroke', id: 'ink', bounds: { x: 38, y: 58, width: 104, height: 104 }, pointCount: 3, width: 4, tone: 'ink' }]);

  const drawn = await wiring.handleAgent(agent, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'add', element: { kind: 'stroke', id: 'mine', points: [0, 0, 10, 10] } }]) });
  assert.equal((drawn.body as { error?: string }).error, 'op 1: only the operator draws strokes; an agent may read or remove one, so nothing changed');
  const changed = await wiring.handleAgent(agent, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'set', id: 'ink', fields: { tone: 'pink' } }]) });
  assert.equal((changed.body as { error?: string }).error, 'op 1: only the operator changes strokes; an agent may read or remove one, so nothing changed');
  const removed = await wiring.handleAgent(agent, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'remove', id: 'ink' }]) });
  assert.equal(removed.status, 200);
});

test('the code map board puts a moved box back at its generated place and keeps a note wired to it across regenerations without queueing them for a connected session, stamps the mapped sha, tints and refreshes a session overlay, draws a design spec as plan steps landed by their Ticket trailers, and refuses an agent any other change to a codemap element', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'codemap-board-'));
  const repoDir = path.join(boardsRoot, 'mapped');
  const writeSource = (repoPath: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(repoDir, repoPath)), { recursive: true });
    fs.writeFileSync(path.join(repoDir, repoPath), text);
  };
  const commitAll = async () => {
    await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
    await execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'map me'], { cwd: repoDir });
  };
  for (let index = 0; index < 21; index++) writeSource(`lib/part${index}.ts`, `export const part${index} = ${index};`);
  for (let index = 0; index < 20; index++) writeSource(`app/screen${index}.ts`, `import { part${index} } from '../lib/part${index}.ts';\nexport const screen${index} = part${index};`);
  await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
  await commitAll();
  const wiring = openWhiteboardWiring({ boardsRoot, reachesCodeMap: (sessionId) => sessionId !== 'outside-studio', codemapNoticeOf: () => 'Code map of mapped: current.' });
  let overlaidPaths = ['app/screen1.ts'];
  const specsRoot = path.join(boardsRoot, 'specs');
  const longStepTitle = 'Add a heavy-command semaphore in spawn-gate and gate verification-wiring with test-concurrency';
  fs.mkdirSync(path.join(specsRoot, 'mapped'), { recursive: true });
  fs.writeFileSync(path.join(specsRoot, 'mapped', 'ship-parts.json'), JSON.stringify({
    status: 'challenged',
    nodes: [{ id: 'G1', kind: 'goal', text: 'ship' }, { id: 'U1', kind: 'unit', title: 'Grow the parts', changes: ['lib/part1.ts'] }, { id: 'U2', kind: 'unit', title: 'Show the parts', changes: ['app/screen1.ts', 'lib/part2.ts'] }, { id: 'U3', kind: 'unit', title: longStepTitle, changes: [] }],
    edges: [{ from: 'U2', kind: 'dependsOn', to: 'U1' }, { from: 'U2', kind: 'dependsOn', to: 'U1' }],
  }));
  const otherRepoDir = path.join(boardsRoot, 'other');
  fs.mkdirSync(otherRepoDir);
  await execFileAsync('git', ['init', '-q'], { cwd: otherRepoDir });
  fs.writeFileSync(path.join(specsRoot, 'mapped', 'blank.json'), JSON.stringify({ nodes: [{ id: 'U1', kind: 'unit', title: '   ', changes: [] }], edges: [] }));
  fs.writeFileSync(path.join(specsRoot, 'mapped', 'foreign.json'), JSON.stringify({ repoRoot: otherRepoDir, nodes: [], edges: [] }));
  const codemap = createCodemapService({ whiteboards: wiring, specsRoot, changesOfSession: async (sessionId) => (sessionId === 'worker' ? { name: 'worker', repos: [{ root: repoDir, paths: overlaidPaths }] } : null) });
  const reader = { id: 'codemap-reader', name: 'reader', project: repoDir };
  assert.ok(await codemap.openArea(repoDir));
  await codemap.handle({ repoDir }, { sub: 'map' });
  const firstRead = await wiring.readPlanBoard(reader, 'Code map');
  assert.ok(firstRead.ok);
  const boardId = firstRead.board.id;
  const libBoxId = [...firstRead.board.elements.values()].find((element) => element.kind === 'box' && element.title === 'lib')?.id ?? '';
  assert.match(libBoxId, /^cm-[0-9a-f]{6}-lib-[0-9a-f]{8}$/);
  const outsideStudio = { id: 'outside-studio', name: 'focus', project: repoDir };
  const listedOutsideStudio = await wiring.handleAgent(outsideStudio, { sub: 'list', all: true });
  assert.deepEqual('boards' in listedOutsideStudio.body ? listedOutsideStudio.body.boards.map((board) => board.id) : null, [], 'a session outside Studio is not shown the Code map board');
  for (const withheld of [{ sub: 'get', board: boardId }, { sub: 'connect', board: boardId }, { sub: 'get', board: 'Code map' }] as const) {
    const refused = await wiring.handleAgent(outsideStudio, withheld);
    assert.equal(refused.status, 403, `${withheld.sub} ${withheld.board} is refused outside Studio`);
  }
  assert.equal(wiring.takeBoardNotice(outsideStudio.id, repoDir), null, 'the first prompt of a session outside Studio names neither the code map nor its board');
  assert.match(wiring.takeBoardNotice('studio-newcomer', repoDir) ?? '', /"Code map" \([^)]+\)[\s\S]*Code map of mapped: current\./);
  const listedInStudio = await wiring.handleAgent(reader, { sub: 'list', all: true });
  assert.deepEqual('boards' in listedInStudio.body ? listedInStudio.body.boards.map((board) => board.id) : null, [boardId]);

  assert.equal((await wiring.handleOperator.put(boardId, z.array(Op).parse([{ op: 'set', id: libBoxId, fields: { place: { at: { x: 900, y: 900 } } } }]))).ok, true);
  const noted = await wiring.handleAgent(reader, { sub: 'put', board: boardId, ops: z.array(Op).parse([{ op: 'add', element: { kind: 'box', id: 'lib-note', title: 'Shared parts', shape: 'note', place: { near: { of: libBoxId, side: 'right' } } } }, { op: 'add', element: { kind: 'wire', id: 'lib-note-wire', from: 'lib-note', to: libBoxId, dashed: true } }]) });
  assert.equal(noted.status, 200);
  for (const refusedOp of [{ op: 'set', id: libBoxId, fields: { title: 'renamed' } }, { op: 'remove', id: libBoxId }, { op: 'add', element: { kind: 'box', id: 'cm-forged', title: 'forged', place: 'aside' } }]) {
    const refused = await wiring.handleAgent(reader, { sub: 'put', board: boardId, ops: z.array(Op).parse([refusedOp]) });
    assert.match((refused.body as { error?: string }).error ?? '', /belong to codemap/);
  }

  await wiring.handleAgent(reader, { sub: 'connect', board: boardId });
  writeSource('tools/build.ts', "import { part0 } from '../lib/part0.ts';\nexport const built = part0;");
  await commitAll();
  const remapped = await codemap.handle({ repoDir }, { sub: 'map' });
  assert.equal(wiring.snapshotMessage().boards.find((board) => board.id === boardId)?.queuedBySessionId[reader.id], 0, 'a redraw of the map never queues for a connected session');
  const remappedSha = remapped.ok ? remapped.reply.status.sha ?? '' : '';
  const secondRead = await wiring.readPlanBoard(reader, boardId);
  assert.ok(secondRead.ok);
  const elements = secondRead.board.elements;
  const movedBox = elements.get(libBoxId);
  assert.notDeepEqual(movedBox?.kind === 'box' ? movedBox.place : null, { at: { x: 900, y: 900 } });
  assert.equal(elements.get('lib-note-wire')?.kind, 'wire');
  assert.ok([...elements.values()].some((element) => element.kind === 'box' && element.title === 'tools'));
  assert.ok([...elements.values()].some((element) => element.kind === 'box' && element.title === `Map at ${remappedSha.slice(0, 7)}: current`));
  const boxTitled = async (title: string) => {
    const read = await wiring.readPlanBoard(reader, boardId);
    assert.ok(read.ok);
    const box = [...read.board.elements.values()].find((element) => element.kind === 'box' && element.title === title);
    return box?.kind === 'box' ? box : null;
  };
  assert.deepEqual((await boxTitled('lib'))?.lines.map((line) => line.text), ['21 files, imported by 2 modules', 'changed by 0 recent commits']);
  assert.deepEqual((await boxTitled('tools'))?.lines.map((line) => line.text), ['1 files, imported by 0 modules', 'changed by 1 recent commits']);
  const overlaid = await codemap.handle({ repoDir, sessionId: 'worker' }, { sub: 'overlay', layer: 'session' });
  assert.match(overlaid.ok ? overlaid.reply.text : '', /session worker changes 1 files in 1 modules, app/);
  assert.equal((await boxTitled('app'))?.tone, 'violet');
  assert.equal((await boxTitled('lib'))?.tone, null);
  assert.deepEqual((await boxTitled('Session worker'))?.lines.map((line) => line.text), ['changes 1 files in 1 modules', 'app']);

  const session = Object.assign(new EventEmitter(), { id: 'worker', path: repoDir });
  codemap.attachSession(session);
  overlaidPaths = ['app/screen1.ts', 'lib/part3.ts', 'lib/new-part.ts'];
  session.emit('post-turn-check');
  for (let attempt = 0; attempt < 200 && (await boxTitled('lib'))?.tone !== 'violet'; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual((await boxTitled('Session worker'))?.lines.map((line) => line.text), ['changes 3 files in 2 modules', 'app', 'lib']);

  const cleared = await codemap.handle({ repoDir }, { sub: 'overlay', layer: 'none' });
  assert.match(cleared.ok ? cleared.reply.text : '', /shows no overlay/);
  assert.equal(await boxTitled('Session worker'), null);
  assert.equal((await boxTitled('app'))?.tone, null);
  const missing = await codemap.handle({ repoDir }, { sub: 'overlay', layer: 'session', id: 'gone' });
  assert.equal(missing.ok ? null : missing.status, 404);

  writeSource('lib/part1.ts', 'export const part1 = 100;');
  await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
  await execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'grow parts', '-m', 'Ticket: ship-parts/U1'], { cwd: repoDir });
  const planned = await codemap.handle({ repoDir }, { sub: 'overlay', layer: 'spec', id: 'ship-parts' });
  assert.match(planned.ok ? planned.reply.text : '', /spec ship-parts draws 3 units as plan steps, 1 landed/);
  const stepOf = async (title: string) => (await boxTitled(title))?.step?.status;
  assert.equal(await stepOf('U1 Grow the parts'), 'landed');
  assert.equal(await stepOf('U2 Show the parts'), 'planned');
  const planRead = await wiring.readPlanBoard(reader, boardId);
  assert.ok(planRead.ok);
  const longStep = [...planRead.board.elements.values()].find((element) => element.kind === 'box' && element.title.startsWith('U3 '));
  assert.ok(longStep?.kind === 'box');
  assert.deepEqual([longStep.title, ...longStep.lines.map((line) => line.text)].join(' '), `U3 ${longStepTitle} changes 0 files`);
  assert.deepEqual(longStep.lines.at(-1), { text: 'changes 0 files', muted: true, key: null, style: 'text' });
  const blank = await codemap.handle({ repoDir }, { sub: 'overlay', layer: 'spec', id: 'blank' });
  assert.match(blank.ok ? '' : blank.error, /a unit node is malformed/);
  const titleById = new Map([...planRead.board.elements.values()].map((element) => [element.id, element.kind === 'box' ? element.title : '']));
  const wiredTitles = [...planRead.board.elements.values()].flatMap((element) => (element.kind === 'wire' && element.id.startsWith('cms-') ? [`${titleById.get(String(element.from))} > ${titleById.get(String(element.to))}`] : [])).sort();
  assert.deepEqual(wiredTitles, ['U1 Grow the parts > U2 Show the parts', 'U1 Grow the parts > lib', 'U2 Show the parts > app', 'U2 Show the parts > lib']);
  const foreign = await codemap.handle({ repoDir }, { sub: 'overlay', layer: 'spec', id: 'foreign' });
  assert.match(foreign.ok ? '' : foreign.error, /belongs to .*other/);
  for (const badSlug of ['../secrets', 'Ship']) assert.equal((await codemap.handle({ repoDir }, { sub: 'overlay', layer: 'spec', id: badSlug })).ok, false);
  assert.equal((await codemap.handle({ repoDir }, { sub: 'overlay', layer: 'none' })).ok, true);
  assert.equal(await boxTitled('U1 Grow the parts'), null);

  const toolsFrameOf = async () => {
    const read = await wiring.readPlanBoard(reader, boardId);
    assert.ok(read.ok);
    const frame = [...read.board.elements.values()].find((element) => element.kind === 'frame' && element.title === 'tools/');
    return frame?.kind === 'frame' ? frame : null;
  };
  const stackedFrame = await toolsFrameOf();
  assert.equal(stackedFrame?.collapsed, true);
  assert.deepEqual(await codemap.setFolderOpen(repoDir, stackedFrame?.contains[0] ?? '', true), { ok: true, isOpen: true });
  assert.equal((await toolsFrameOf())?.collapsed, false);
  assert.deepEqual(await codemap.setFolderOpen(repoDir, stackedFrame?.id ?? '', true), { ok: true, isOpen: true });
  assert.equal((await toolsFrameOf())?.collapsed, false, 'a second open request leaves the folder open');
  assert.deepEqual(await codemap.setFolderOpen(repoDir, stackedFrame?.id ?? '', false), { ok: true, isOpen: false });
  assert.equal((await toolsFrameOf())?.collapsed, true);
  assert.equal((await codemap.setFolderOpen(repoDir, libBoxId, true)).ok, false);
  overlaidPaths = ['tools/build.ts'];
  await codemap.handle({ repoDir, sessionId: 'worker' }, { sub: 'overlay', layer: 'session' });
  assert.deepEqual(await codemap.setFolderOpen(repoDir, stackedFrame?.id ?? '', true), { ok: true, isOpen: true });
  assert.equal((await toolsFrameOf())?.collapsed, false);
  assert.deepEqual(await codemap.setFolderOpen(repoDir, stackedFrame?.id ?? '', false), { ok: true, isOpen: false });
  assert.equal((await toolsFrameOf())?.collapsed, true);
});

test('a step session that ends while another plan run waits in the queue leaves the step that run restarts building, and a run still queued at its start deadline answers busy without starting a step', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'plan-race-'));
  const project = path.join(boardsRoot, 'app');
  const runner = { id: 'plan-runner', name: 'runner', project };
  const wiring = openWhiteboardWiring({ boardsRoot, projectOf: () => project });
  const boardId = ((await wiring.handleAgent(runner, { sub: 'new', title: 'Race it' })).body as { board: { id: string } }).board.id;
  const stepOp = (id: string) => ({ op: 'add', element: { kind: 'box', id, title: `Build ${id}`, place: 'plan', step: { status: 'planned' } } });
  const putOps = async (ops: unknown[]) => assert.equal((await wiring.handleAgent(runner, { sub: 'put', board: boardId, ops: z.array(Op).parse(ops) })).status, 200);
  await putOps([stepOp('a')]);
  const liveChildren = new Map<string, EventEmitter>();
  let holdSpawn: Promise<void> | null = null;
  let heldStepTitle = 'Build b';
  let hasHeldSpawnStarted = false;
  let completedPlanReads = 0;
  const ports: PlanRunPorts = {
    readPlanBoard: async (boardRef) => {
      const read = await wiring.readPlanBoard(runner, boardRef);
      completedPlanReads += 1;
      return read;
    },
    setStepStatus: async (id, stepId, status) => { assert.equal((await wiring.handleAgent(runner, { sub: 'put', board: id, ops: [{ op: 'set', id: stepId, fields: { step: { status } } }] })).status, 200); },
    spawnStep: async (name) => {
      if (name === heldStepTitle && holdSpawn) {
        hasHeldSpawnStarted = true;
        await holdSpawn;
      }
      const childId = `child-${liveChildren.size + 1}-${name}`;
      const events = new EventEmitter();
      liveChildren.set(childId, events);
      return { ok: true, childId, childName: name, onLanded: (listener) => { events.once('commits-landed', listener); }, onEnded: (listener) => { events.once('teardown', listener); } };
    },
    isLive: (sessionId) => liveChildren.has(sessionId),
    isStepHeldByBranch: async () => false,
    tellRunner: () => {},
  };
  const runs = createPlanRuns({ warn: (message) => assert.fail(message) });
  const statuses = async () => planSteps(Board.parse(((await wiring.handleAgent(runner, { sub: 'get', board: boardId })).body as { board: unknown }).board)).map((step) => `${step.boxId}:${step.status}`);
  await runs.run(boardId, ports);
  const [firstChildOfA = ''] = liveChildren.keys();
  await putOps([stepOp('b')]);
  let releaseSpawn = () => {};
  holdSpawn = new Promise((resolve) => { releaseSpawn = resolve; });
  const heldRun = runs.run(boardId, ports);
  await waitFor(() => hasHeldSpawnStarted, 'held plan run reached spawn for b', 5000);
  const readsBeforeQueuedRun = completedPlanReads;
  const queuedRun = runs.run(boardId, ports);
  await waitFor(() => completedPlanReads > readsBeforeQueuedRun, 'queued plan run entered the board queue', 5000);
  liveChildren.get(firstChildOfA)?.emit('teardown');
  liveChildren.delete(firstChildOfA);
  releaseSpawn();
  await Promise.all([heldRun, queuedRun]);
  await runs.run(boardId, ports);
  assert.deepEqual(await statuses(), ['a:building', 'b:building']);
  assert.equal([...liveChildren.keys()].filter((childId) => childId.endsWith('Build a')).length, 1);
  await putOps([stepOp('c')]);
  heldStepTitle = 'Build c';
  hasHeldSpawnStarted = false;
  holdSpawn = new Promise((resolve) => { releaseSpawn = resolve; });
  const runHoldingTheBoard = runs.run(boardId, ports);
  await waitFor(() => hasHeldSpawnStarted, 'held plan run reached spawn for c', 5000);
  const childCountBeforeLateRun = liveChildren.size;
  const realNowMs = clock.nowMs;
  let clockReadCount = 0;
  clock.nowMs = () => realNowMs() + (clockReadCount++ === 0 ? 0 : SPAWN_START_WAIT_LIMIT_MS);
  try {
    const lateRun = await runs.run(boardId, ports);
    assert.equal(lateRun.status, 409);
    assert.match(String((lateRun.body as { error?: unknown }).error), /another whiteboard run or a landing is still starting steps on "Race it"; run glimmervoid whiteboard run \S+ again/);
  } finally {
    clock.nowMs = realNowMs;
  }
  assert.equal(liveChildren.size, childCountBeforeLateRun);
  releaseSpawn();
  await runHoldingTheBoard;
  assert.deepEqual(await statuses(), ['a:building', 'b:building', 'c:building']);
});

test('a plan run spawns each planned step whose earlier steps landed, starts the next once a step merges unless it was added after the run, reopens a step the moment its session ends unlanded or once a restart forgot it, tells the runner each landing and reopening on that step session, and refuses a loop', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(fixture.tmpDir, 'plan-run-'));
  const project = path.join(boardsRoot, 'app');
  const runner = { id: 'plan-runner', name: 'runner', project };
  const wiring = openWhiteboardWiring({ boardsRoot, projectOf: () => project });
  const boardId = ((await wiring.handleAgent(runner, { sub: 'new', title: 'Ship it' })).body as { board: { id: string } }).board.id;
  const stepOp = (id: string) => ({ op: 'add', element: { kind: 'box', id, title: `Build ${id}`, place: 'plan', step: { status: 'planned' }, lines: [{ text: `details of ${id}` }] } });
  const wireOp = (from: string, to: string) => ({ op: 'add', element: { kind: 'wire', id: `${from}-to-${to}`, from, to } });
  const putOps = async (ops: unknown[]) => assert.equal((await wiring.handleAgent(runner, { sub: 'put', board: boardId, ops: z.array(Op).parse(ops) })).status, 200);
  await putOps([stepOp('a'), stepOp('b'), stepOp('c'), wireOp('a', 'c'), wireOp('b', 'c')]);

  const childEvents = new Map<string, EventEmitter>();
  const prompts: string[] = [];
  const toldRunner: string[] = [];
  const toldRunnerBy: string[] = [];
  let refuseSpawnsAfter = Number.POSITIVE_INFINITY;
  const startDeadlinesMs: (number | undefined)[] = [];
  const portsFor = (): PlanRunPorts => ({
    readPlanBoard: (boardRef) => wiring.readPlanBoard(runner, boardRef),
    setStepStatus: async (id, stepId, status) => {
      const reply = await wiring.handleAgent(runner, { sub: 'put', board: id, ops: [{ op: 'set', id: stepId, fields: { step: { status } } }] });
      assert.equal(reply.status, 200);
    },
    spawnStep: async (name, prompt, startDeadlineMs) => {
      if (prompts.length >= refuseSpawnsAfter) return { ok: false, error: 'this session already runs 3 spawned sessions' };
      prompts.push(prompt);
      startDeadlinesMs.push(startDeadlineMs);
      const childId = `child-${prompts.length}`;
      const events = new EventEmitter();
      childEvents.set(childId, events);
      return { ok: true, childId, childName: name, onLanded: (listener) => { events.once('commits-landed', listener); }, onEnded: (listener) => { events.once('teardown', listener); } };
    },
    isLive: (sessionId) => childEvents.has(sessionId),
    isStepHeldByBranch: async () => false,
    tellRunner: (childId, text) => { toldRunnerBy.push(childId); toldRunner.push(text); },
  });
  const ports = portsFor();
  const runs = createPlanRuns({ warn: (message) => assert.fail(message) });
  const statuses = async () => planSteps(Board.parse(((await wiring.handleAgent(runner, { sub: 'get', board: boardId })).body as { board: unknown }).board)).map((step) => `${step.boxId}:${step.status}`);
  const waitForRunnerNotice = () => waitFor(() => toldRunner.length > 0, 'runner received a plan notice', 5000);
  const childOfPrompt = (stepTitle: string) => `child-${prompts.findLastIndex((prompt) => prompt.includes(`"${stepTitle}"`)) + 1}`;

  assert.equal((await runs.run('Ship it', ports)).status, 200);
  assert.deepEqual(await statuses(), ['a:building', 'b:building', 'c:planned']);
  const [firstStartDeadlineMs] = startDeadlinesMs;
  assert.equal(typeof firstStartDeadlineMs, 'number', 'a run bounds its starts so its reply lands inside the agent tool limit');
  assert.deepEqual(startDeadlinesMs.splice(0), [firstStartDeadlineMs, firstStartDeadlineMs], 'every start of one run shares one deadline');
  assert.match(prompts[0] ?? '', /Build a.*\n- details of a\n.*glimmervoid push/s);

  await putOps([stepOp('late')]);
  const childOfA = childOfPrompt('Build a');
  childEvents.get(childOfA)?.emit('commits-landed');
  await waitForRunnerNotice();
  childEvents.get(childOfA)?.emit('teardown');
  assert.deepEqual(await statuses(), ['a:landed', 'b:building', 'late:planned', 'c:planned'], 'a step added after the run waits for another run, and a landed step stays landed when its session ends');
  assert.deepEqual([toldRunner.splice(0), toldRunnerBy.splice(0)], [['The plan step a landed.'], [childOfA]]);

  const childOfB = childOfPrompt('Build b');
  childEvents.get(childOfB)?.emit('teardown');
  await waitForRunnerNotice();
  assert.deepEqual(await statuses(), ['a:landed', 'b:planned', 'late:planned', 'c:planned'], 'a step is planned again as soon as its session ends unlanded');
  assert.match(toldRunner.splice(0).join('\n'), /The plan step b is planned again, because its session ended before its work landed; run glimmervoid whiteboard run/);
  assert.deepEqual(toldRunnerBy.splice(0), [childOfB]);
  await runs.run(boardId, ports);
  assert.deepEqual(await statuses(), ['a:landed', 'b:building', 'late:building', 'c:planned']);
  childEvents.get(childOfPrompt('Build late'))?.emit('teardown');
  await waitForRunnerNotice();
  toldRunner.splice(0);
  toldRunnerBy.splice(0);

  childEvents.delete(childOfPrompt('Build b'));
  refuseSpawnsAfter = prompts.length;
  const refused = await runs.run(boardId, ports);
  assert.match(String((refused.body as { note?: string }).note), /2 ready steps wait because the spawn was refused \(this session already runs 3 spawned sessions\)/);
  assert.deepEqual(await statuses(), ['a:landed', 'b:planned', 'late:planned', 'c:planned'], 'a step whose session ended is reopened');

  refuseSpawnsAfter = Number.POSITIVE_INFINITY;
  await runs.run(boardId, ports);
  refuseSpawnsAfter = prompts.length;
  childEvents.get(childOfPrompt('Build b'))?.emit('commits-landed');
  await waitForRunnerNotice();
  assert.match(toldRunner[0] ?? '', /b landed, but the steps after it did not all start: this session already runs 3 spawned sessions/);

  refuseSpawnsAfter = Number.POSITIVE_INFINITY;
  await runs.run(boardId, ports);
  assert.deepEqual(await statuses(), ['a:landed', 'b:landed', 'late:building', 'c:building']);
  const promptsBeforeRestart = prompts.length;
  childEvents.clear();
  await createPlanRuns({ warn: (message) => assert.fail(message) }).run(boardId, portsFor());
  assert.deepEqual([await statuses(), prompts.length - promptsBeforeRestart], [['a:landed', 'b:landed', 'late:building', 'c:building'], 2], 'a restart reopens and restarts the steps it no longer tracks');

  await putOps([wireOp('c', 'b')]);
  const looped = await runs.run(boardId, ports);
  assert.equal(looped.status, 409);
  assert.match(String((looped.body as { error?: string }).error), /never finishes/);
});

test('whiteboard ask and server-placed pull request cards do not fail the owning session board-layout check', async () => {
  const boardsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-ask-layout-'));
  const repoDir = path.join(boardsRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const wiring = openWhiteboardWiring({ boardsRoot });
  const codemapCaller = { id: CODEMAP_AUTHOR.id, name: CODEMAP_AUTHOR.name, project: repoDir };
  const asker = { id: 'asker-session', name: 'dispatcher', path: repoDir };

  const createdMap = await wiring.handleAgent(codemapCaller, { sub: 'new', title: 'Code map' });
  assert.equal(createdMap.status, 200);
  const mapBoardId = (createdMap.body as { board: { id: string } }).board.id;
  const mapOps = z.array(Op).parse([
    { op: 'add', element: { kind: 'box', id: 'cm-target', title: 'server/whiteboard', place: { at: { x: 40, y: 240 } } } },
    { op: 'add', element: { kind: 'box', id: 'cm-north-1', title: 'north 1', place: { at: { x: 360, y: 40 } } } },
    { op: 'add', element: { kind: 'box', id: 'cm-south-1', title: 'south 1', place: { at: { x: 360, y: 460 } } } },
    { op: 'add', element: { kind: 'wire', id: 'cm-wall-1', from: 'cm-north-1', to: 'cm-south-1' } },
    { op: 'add', element: { kind: 'box', id: 'cm-north-2', title: 'north 2', place: { at: { x: 520, y: 40 } } } },
    { op: 'add', element: { kind: 'box', id: 'cm-south-2', title: 'south 2', place: { at: { x: 520, y: 460 } } } },
    { op: 'add', element: { kind: 'wire', id: 'cm-wall-2', from: 'cm-north-2', to: 'cm-south-2' } },
  ]);
  assert.equal((await wiring.putWithoutReadCheck(codemapCaller, mapBoardId, mapOps)).status, 200);

  const delivered: Array<{ sessionId: string; text: string }> = [];
  const boardAsks = createBoardAsks({
    boards: wiring,
    mapOf: async () => ({ ok: true, boardId: mapBoardId, boxIdByPath: { 'server/whiteboard/board-ask.ts': 'cm-target' } }),
    sendToSession: (sessionId, text) => {
      delivered.push({ sessionId, text });
      return { ok: true };
    },
    sessionNameOf: () => null,
  });

  const asked = await boardAsks.ask(asker, { about: 'server/whiteboard/board-ask.ts', question: 'Keep the dashed about wire?', options: ['Yes', 'No'] });
  assert.equal(asked.status, 200);
  assert.equal(asked.body.ok, true);
  const askId = (asked.body as { ok: true; ask: string }).ask;
  const aboutWireId = `${askId}-about`;

  const mapBoard = await wiring.boardOf(mapBoardId);
  assert.ok(mapBoard);
  const askBox = mapBoard.elements.get(askId);
  const aboutWire = mapBoard.elements.get(aboutWireId);
  assert.ok(askBox?.kind === 'box' && askBox.author === asker.name && askBox.ask?.sessionId === asker.id);
  assert.ok(aboutWire?.kind === 'wire' && aboutWire.from === askId && aboutWire.to === 'cm-target' && aboutWire.dashed === true);
  const mapWarnings = layoutBoard(mapBoard).warnings;
  assert.ok(mapWarnings.some((warning) => warning.includes(aboutWireId) && warning.includes('crosses wire')), `expected crossing warning naming ${aboutWireId}, got: ${JSON.stringify(mapWarnings)}`);

  assert.deepEqual(await wiring.layoutChecksOf(asker.id), []);
  assert.deepEqual(await openWhiteboardWiring({ boardsRoot }).layoutChecksOf(asker.id), []);

  assert.equal((await wiring.handleAgent({ id: asker.id, name: asker.name, project: repoDir }, { sub: 'connect', board: mapBoardId })).status, 200);
  assert.equal((await wiring.handleAgent({ id: asker.id, name: asker.name, project: repoDir }, { sub: 'get', board: mapBoardId })).status, 200);
  assert.equal((await wiring.handleAgent({ id: asker.id, name: asker.name, project: repoDir }, { sub: 'put', board: mapBoardId, ops: z.array(Op).parse([
    { op: 'add', element: { kind: 'box', id: 'plan-north', title: 'Plan north', place: { at: { x: 780, y: 40 } } } },
    { op: 'add', element: { kind: 'box', id: 'plan-south', title: 'Plan south', place: { at: { x: 780, y: 460 } } } },
    { op: 'add', element: { kind: 'wire', id: 'plan-wire', from: 'plan-north', to: 'plan-south' } },
  ]) })).status, 200);
  const mapBoardWithPlan = await wiring.boardOf(mapBoardId);
  assert.ok(mapBoardWithPlan);
  assert.ok(layoutBoard(mapBoardWithPlan).warnings.some((warning) => warning.includes(aboutWireId) && warning.includes('plan-wire')));
  const [layoutCheck] = await wiring.layoutChecksOf(asker.id);
  assert.equal(layoutCheck?.status, 'pass', `expected board-layout pass with about wire crossing session wire on map, got: ${JSON.stringify(layoutCheck)}`);

  const answered = await boardAsks.answer(mapBoardId, askId, 'Yes');
  assert.deepEqual(answered, { ok: true });
  assert.deepEqual(delivered, [{ sessionId: asker.id, text: 'Answer to your board question "Keep the dashed about wire?": Yes' }]);
  const mapBoardAfterAnswer = await wiring.boardOf(mapBoardId);
  assert.equal(mapBoardAfterAnswer?.elements.has(askId), false);
  assert.equal(mapBoardAfterAnswer?.elements.has(aboutWireId), false);

  const prOwnerId = 'pr-owner-session';
  const prBoxId = 'pr-42-deadbeef';
  const placedPr = await wiring.putPrCard(mapBoardId, {
    boxId: prBoxId,
    fields: {
      title: '#42 Fix board layout blame on server-placed pull request cards with long titles',
      icon: 'git-branch',
      lines: [
        { key: 'State', text: 'Open', style: 'kv', muted: false },
        { key: 'Checks', text: 'Passing', style: 'kv', muted: false },
      ],
      tone: 'green',
      pullRequest: { url: 'https://github.com/example/repo/pull/42' },
    },
    height: 150,
    anchorBoxId: 'cm-target',
    ownerSessionId: prOwnerId,
  });
  assert.equal(placedPr.status, 200, JSON.stringify(placedPr.body));
  const mapBoardWithPr = await wiring.boardOf(mapBoardId);
  assert.ok(mapBoardWithPr);
  const prBox = mapBoardWithPr.elements.get(prBoxId);
  assert.ok(prBox?.kind === 'box' && typeof prBox.place === 'object' && prBox.place !== null && 'at' in prBox.place);
  const { x: prX, y: prY } = prBox.place.at;
  assert.equal((await wiring.putWithoutReadCheck(codemapCaller, mapBoardId, z.array(Op).parse([
    { op: 'add', element: { kind: 'box', id: 'cm-pr-overlap', title: 'Overlapped map box', place: { at: { x: prX, y: prY } } } },
  ]))).status, 200);
  const mapBoardAfterMapUpdate = await wiring.boardOf(mapBoardId);
  assert.ok(mapBoardAfterMapUpdate);
  const prWarnings = layoutBoard(mapBoardAfterMapUpdate).warnings;
  assert.ok(prWarnings.some((warning) => warning.includes(prBoxId)), `expected layout warning naming ${prBoxId}, got: ${JSON.stringify(prWarnings)}`);
  assert.deepEqual(await wiring.layoutChecksOf(prOwnerId), []);
  assert.deepEqual(await openWhiteboardWiring({ boardsRoot }).layoutChecksOf(prOwnerId), []);
});
