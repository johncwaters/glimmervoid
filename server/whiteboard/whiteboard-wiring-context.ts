import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { BOX_ROLES, NOTE_TONES, TEXT_SIZES, WHITEBOARD_LIMITS } from '../../shared/contracts/whiteboard.ts';
import { BOX_SHAPES } from '../../shared/whiteboard-shapes.ts';
import type { Board, BoardChange, BoardReview, BoardSummary, BoxMedia, Element, Op, OperatorOp, WhiteboardAgentRequest } from '../../shared/contracts/whiteboard.ts';
import type { BoardRecord } from '../../shared/contracts/whiteboard.ts';
import type { TelemetryEventProperties } from '../../shared/contracts/telemetry.ts';
import type { AgentReplyBodyOf } from '../../shared/contracts/session.ts';
import type { UnsentServerMessageOf } from '../../shared/contracts/control-messages.ts';
import type { DiffBefore, LocatedBoxes, SlideChain, WhiteboardPatch } from '../../shared/contracts/control/whiteboard-messages.ts';
import type { ControlMessageRecord } from '../core/control-replay-core.ts';
import type { Author } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { Rect } from '../../shared/whiteboard-layout-core.ts';
import type { StagedElements } from './board-store-core.ts';
import { createBoardTileService } from './board-tile-service.ts';
import type { BoardPictureRead, BoardTileService, LayoutSummary, PictureImage } from './board-tile-service.ts';
import type { PageDrawer } from './page-drawing.ts';
import type { PictureOptions } from '../../mcp/core/board-reading.ts';
import { LAYOUT_CACHE_FILENAME } from './layout-cache.ts';
import { createOpenStepLogs } from './open-step-log.ts';
import type { ChangeScope } from '../../session/worktree/worktree-lifecycle-context.ts';
import type { PlanStep } from '../../shared/whiteboard-plan-core.ts';
import { DEVICE_NAMES } from '../../shared/whiteboard-devices.ts';
import { ICON_NAMES } from '../../shared/whiteboard-icons.ts';
import type { CheckOutcome } from '../../shared/contracts/verification.ts';
import { createKeyedSerialQueue, createSerialQueue } from '../spawn-gate.ts';
import { unloadedNote } from './page-bundle.ts';
import type { UnloadedReference } from './page-bundle.ts';
import { createWhiteboardAssetStore } from './whiteboard-assets.ts';
import type { WhiteboardAssetStore } from './whiteboard-assets.ts';
import type { LinkSync } from './linked-board.ts';
import { createBoardStore } from './board-store-client.ts';
import { clock } from '../../shared/clock.ts';

const WHITEBOARDS_FOLDER_NAME = 'whiteboards';
const BOARD_FILE_EXTENSION = '.json';
const RENDERS_FOLDER_NAME = 'renders';
const LINK_NOT_SYNCED_TEXT = 'Not synced with the folder yet';
const GLIMMERVOID_AUTHOR: Author = Object.freeze({ id: 'glimmervoid', name: 'Glimmervoid' });
const DELETED_BOARD_TEXT = 'that board was deleted';
const UNREADABLE_BOARD_TEXT = 'that board could not be read from the board store, so nothing changed; try again';
const DAMAGED_BOARD_TEXT = 'that board has stored elements that cannot be read, so nothing changed';

const PUT_GUIDE = [
  'glimmervoid whiteboard put <board> <ops> takes a JSON array of ops, - to read it from stdin, or --file <path> to read it from a file, for example',
  '\'[{"op":"add","element":{"kind":"box","id":"parse","title":"Parse feed","icon":"function","place":{"at":{"x":40,"y":40}}}},',
  '{"op":"add","element":{"kind":"box","id":"store","title":"Store","shape":"icon","icon":"database","place":{"near":{"of":"parse","side":"right","gap":60}}}},',
  '{"op":"add","element":{"kind":"wire","id":"w1","from":"parse","to":"store","dashed":true,"label":"on retry"}},',
  '{"op":"set","id":"parse","fields":{"title":"Parse and dedupe"}},{"op":"remove","id":"w1"}]\'.',
  'Pick the layout that fits what you draw; the example shows op syntax, not a preferred shape.',
  'Draw in the board language: each card is one idea in a few words (24 at most, title and lines together, or the put is refused) with an icon; a relation is a wire with a one to three word label; a plan or context too big for a few cards is drawn, as a table or an HTML page shown on the board, and prose stays in chat; a tone means what the legend says.',
  `Give a box the role it plays, as in "role":"proof", from ${BOX_ROLES.join(', ')}: the board draws that role's icon and tone and lists the role in the legend, and an icon or tone set on the box draws in its place.`,
  `Element kinds: box (title, icon, role, place, lines, refs, change none|added|removed|relabeled, was, order, shape ${BOX_SHAPES.join('|')}, tone ${NOTE_TONES.join('|')} as a fill tint on a box, decision, ellipse or note, textSize ${TEXT_SIZES.join('|')} for the title, titleGradient to draw the title in a gradient, fullBleed on a box with media to drop its title and padding so the media fills it, autoplay on a box showing a video to play it muted and looping while on screen, backdrop on a box showing a page, video or image to fill the board view behind everything with it, feeds ["sessions"] on a box showing a page to send it each session name, agent and state as window.glimmervoidFeed and a glimmervoid:feed event, width up to ${WHITEBOARD_LIMITS.boxWidthMax}, height, device, fit, borderless, params, step {status planned|building|landed} to make it a plan step), wire (from and to each a box id or a free point {"x","y"}, dashed, flow to animate a glow and particles along it, tone plain|fail|join, width thin|bold, arrows none|end|both, route elbow|sharp|curved where elbow routes around boxes and sharp or curved runs straight or bowed, label, fromSide and toSide left|right|top|bottom), frame (title, contains, collapsed).`,
  'To show a picture, video, HTML page, Markdown document, Fountain screenplay, CSV, TSV or XLSX sheet or PowerPoint deck, run glimmervoid whiteboard attach <path> (PNG, JPEG, WebP, GIF, SVG, MP4, WebM, HTML, Markdown, Fountain, CSV, TSV, XLSX or PPTX) and set the media it returns on a box unchanged except alt, as in "media":{"kind":"image","asset":"<id>","mime":"image/png","width":800,"height":600,"alt":"login screen","hasPreview":false}; a picture or video first frame draws under the box lines, a page runs live for the operator and draws as the page looks in whiteboard view and render when this machine has Chrome, Edge, Brave or Chromium installed (drawn with no network, so keep its scripts in its own files rather than loading them from the web), a video without a first frame shows as a labelled placeholder, a Markdown document shows the operator its rendered text, a Fountain screenplay shows laid out as a script, which they can edit and save on the board, and a CSV, TSV or XLSX sheet shows its rows as a grid, which the operator can edit for CSV and TSV and only read for XLSX, and a PowerPoint deck shows as a labelled card the operator opens to read slide by slide; whiteboard doc reads a document or sheet back as its text.',
  `An icon draws before a box title in the text color, as in "icon":"database"; a box with shape icon holds no lines or media and draws its required icon large with the title under it. The icons are ${ICON_NAMES.join(', ')}.`,
  `A box with shape device draws a ${DEVICE_NAMES.join(', ')} with its media on the screen, as in "shape":"device","device":"phone","fit":"fill" plus media from attach; fill covers the screen and crops, fit shows all of the media letterboxed, a device box holds no lines, and without media it draws an empty screen with its title for a wireframe. A device or icon box draws with no card fill or outline, standing alone with its title, and "borderless":false gives it the card; "borderless":true on a box or decision drops its card the same way, so a picture or plain text stands alone; a note always draws its card.`,
  'A line takes style text|code|item|kv; kv needs a key, as in {"style":"kv","key":"timeout","text":"30s"}.',
  'A plan step is a box with a step; a wire from one step to another means the second is built after the first, cycles allowed. A step with place "plan" sits in the build-order band above the free drawing until moved. glimmervoid whiteboard plan add|after|status|show edits and reads them.',
  `A box with shape note is a note card, signed from its author, the writer the server records: wire it dashed to the box it is about and remove it once settled; a tone draws it as a colored sticky note. A box height is a least height the content can still exceed. A box you add with no width is stored at the smallest width, 220 to 480, that fits its title on one line and cuts no word of its lines; a word no width up to 480 fits does not widen the box. A frame with collapsed true draws as one stack card of its first box. A stroke is ink the operator drew: a read gives its bounds, and you may remove one but never add or set one.`,
  'The board is a free canvas: every box needs a place, {"at":{"x","y"}} pixels, {"near":{"of":"parse","side":"right|left|top|bottom","gap":60}} beside another box, "aside" stacked right of the drawing lowest order first (side notes such as prior art; no box can sit near one), or "plan" in the build-order band for a plan step; near only places the box once, so it is stored as the point it lands on and stays put when that box later moves or grows; build columns, rows or lanes yourself from points, frames and borderless boxes. An align op lines placed boxes up in one step, as in {"op":"align","ids":["parse","check","save"],"as":"row"}: row gives every box the top of the highest and the height of the tallest, column the left of the leftmost and the width of the widest; it is stored as a set of each box, so add the boxes in an earlier op of the same put or before.',
  'A planned step whose ref files already changed, or a landed one whose ref files are unchanged or uncommitted, comes back as a warning.',
  'Point a box at code with refs ["path", "path#L12", "path#L12-L30"], relative to the board code session worktree (codeSessionId, the creating session by default). A ref that names no file or runs past the end comes back as a warning.',
  'Mark what a change does to a box with change: added and removed for parts it brings or takes away, relabeled with was set to the old title for a rename.',
  'A decision is a box with shape:"decision", drawn as a diamond; label each wire that leaves it with its branch.',
  'Wires route around every box on their own; set fromSide or toSide to pick where one attaches.',
  'The legend lists every wire style in use on its own; a board op with legend [{tone, dashed, label}] renames an entry or adds one.',
  'A put is applied whole or refused whole.',
  'glimmervoid whiteboard get <board> returns the board and a one-line summary of each change others made since this session last read it;',
  'add --layout to see where every box, wire and label landed, which refs need fixing and which changed files no ref covers, or run glimmervoid whiteboard render <board> --out board.svg to draw it as the dashboard does.',
].join(' ');

interface WhiteboardCaller {
  id: string;
  name: string;
  project: string;
  cwd?: string;
}

type BoardAgentRequest = Exclude<WhiteboardAgentRequest, { sub: 'run' }>;

interface WhiteboardReply {
  status: number;
  body: AgentReplyBodyOf<'whiteboard'>;
  patch?: WhiteboardPatch;
  restoreWarnings?: string[];
}

type StagedWrite = StagedElements & { restoreWarnings: string[]; commit: () => void };
type CommittedReply = { reply: WhiteboardReply };
type RecordChange = {
  ok: true; record: BoardRecord; reply: WhiteboardReply; patch?: WhiteboardPatch; staged?: StagedWrite; replyAfterCommit?: (record: BoardRecord, layout: LayoutSummary | null) => CommittedReply;
} | { ok: false; reply: WhiteboardReply };

type AppliedOps = { ok: true; record: BoardRecord; patch: WhiteboardPatch; staged: StagedWrite } | { ok: false; error: string };

type OperatorReply = {
  ok: boolean;
  error: string | null;
  board?: Board;
  summary?: BoardSummary;
  review?: BoardReview;
  slides?: SlideChain;
  located?: LocatedBoxes;
  patch?: WhiteboardPatch;
  isConflict?: boolean;
  savedMedia?: BoxMedia;
  warnings?: string[];
};

type SessionActedForOf = (elementId: string | null) => string | null;
type PutRefusalCheck = (recordBefore: BoardRecord, afterById: ReadonlyMap<string, Element | null>) => string | null;
type RecordLoad = { ok: true; record: BoardRecord } | { ok: false; reply: WhiteboardReply };

interface CodeContext {
  root: string;
  readChangeScopes: () => Promise<ChangeScope[]>;
}

interface ProvisionalBoardNaming {
  boardId: string;
  provisionalTitle: string;
  sessionId: string;
  cardTitle: string;
  caption: string | null;
}

interface WhiteboardWiringOptions {
  boardsRoot: string;
  broadcastControl?: (message: ControlMessageRecord) => void;
  now?: () => number;
  newBoardId?: () => string;
  logger?: Pick<Console, 'warn'> & Partial<Pick<Console, 'log'>>;
  codeContextOf?: (sessionId: string) => CodeContext | null;
  projectOf?: (sessionId: string) => string | null;
  parentIdOf?: (sessionId: string) => string | null;
  onBoardNamedProvisionally?: (naming: ProvisionalBoardNaming) => void;
  reportBoardOpened?: (report: TelemetryEventProperties<'board_opened'>) => void;
  drawPage?: PageDrawer | null;
  dashboardOrigin?: (() => string) | null;
  displayAssetIds?: () => ReadonlySet<string> | null;
}

interface BoardReadingOf {
  title: string;
  version: number;
  plan: PlanStep[];
  layoutWarnings: string[];
}

interface WhiteboardLayouts {
  rendersRoot: string;
  isBoardDeleted(boardId: string): boolean;
  findBoardId(ref: string, callerProject: string | null): Promise<{ ok: true; boardId: string } | { ok: false; reply: WhiteboardReply }>;
  readingOf(boardId: string): Promise<BoardReadingOf | null>;
  summaryOf(boardId: string): Promise<LayoutSummary | null>;
  boxRectsOf(boardId: string, boxIds: readonly string[]): Promise<Record<string, Rect>>;
  pictureImagesOf(boardId: string, options: PictureOptions): Promise<PictureImage[] | null>;
  pictureOf(boardId: string, dataUriByAssetId: Record<string, string>, options: PictureOptions): Promise<BoardPictureRead | null>;
}

interface WhiteboardPort {
  loaded: Promise<void>;
  assets: WhiteboardAssetStore;
  handleAgent(caller: WhiteboardCaller, request: BoardAgentRequest): Promise<WhiteboardReply>;
  layoutChecksOf(sessionId: string): Promise<CheckOutcome[]>;
  layoutFreshnessOf(sessionId: string): string;
  putWithoutReadCheck(caller: WhiteboardCaller, boardRef: string, ops: readonly Op[]): Promise<WhiteboardReply>;
  boardOf(boardId: string): Promise<Board | null>;
  boxRectsOf(boardId: string, boxIds: readonly string[]): Promise<Record<string, Rect>>;
  readPlanBoard(caller: WhiteboardCaller, boardRef: string): Promise<{ ok: true; board: Board; summary: BoardSummary } | { ok: false; reply: WhiteboardReply }>;
  handleOperator: {
    create(title: string): Promise<OperatorReply>;
    put(boardId: string, ops: readonly OperatorOp[], expected?: DiffBefore): Promise<OperatorReply>;
    remove(boardId: string): Promise<OperatorReply>;
    get(boardId: string): Promise<OperatorReply>;
    review(boardId: string): Promise<OperatorReply>;
    slides(boardId: string): Promise<OperatorReply>;
    locate(boardId: string, boxIds: readonly string[]): Promise<OperatorReply>;
    connect(boardId: string, sessionId: string): Promise<OperatorReply>;
    disconnect(boardId: string, sessionId: string): Promise<OperatorReply>;
    detach(boardId: string, sessionId: string): Promise<OperatorReply>;
    saveLinkedDoc(boardId: string, boxId: string, text: string, baseAsset: string): Promise<OperatorReply>;
  };
  retitleProvisionalBoard(boardId: string, provisionalTitle: string, title: string, namedForSessionId: string): Promise<boolean>;
  forgetSession(sessionId: string): Promise<void>;
  forgetClosedSessions(isClosedSession: (sessionId: string) => boolean): Promise<void>;
  fileUnfiledBoards(): Promise<void>;
  followLinkedFolders(): Promise<void>;
  stopFollowingLinkedFolders(): void;
  close(): Promise<void>;
  takeBoardNotice(sessionId: string): string | null;
  snapshotMessage(): UnsentServerMessageOf<'whiteboards-snapshot'>;
  tiles: Pick<BoardTileService, 'view' | 'forget' | 'operatorViewOf'>;
  layouts: WhiteboardLayouts;
}

interface WhiteboardWiringContext {
  boardsRoot: string;
  broadcastControl: (message: ControlMessageRecord) => void;
  now: () => number;
  newBoardId: () => string;
  logger: Pick<Console, 'warn'> & Partial<Pick<Console, 'log'>>;
  codeContextOf: (sessionId: string) => CodeContext | null;
  projectOf: (sessionId: string) => string | null;
  parentIdOf: (sessionId: string) => string | null;
  onBoardNamedProvisionally: (naming: ProvisionalBoardNaming) => void;
  dashboardOrigin: (() => string) | null;
  displayAssetIds: () => ReadonlySet<string> | null;
  recordsByBoardId: Map<string, BoardRecord>;
  deletedBoardIds: Set<string>;
  unloadedBoardIds: Set<string>;
  loadingByBoardId: Map<string, Promise<RecordLoad>>;
  writeQueue: ReturnType<typeof createKeyedSerialQueue>;
  globalBoardQueue: ReturnType<typeof createSerialQueue>;
  store: ReturnType<typeof createBoardStore>;
  assets: WhiteboardAssetStore;
  tiles: BoardTileService;
  openStepLogs: ReturnType<typeof createOpenStepLogs>;
  linkStateByBoardId: Map<string, Pick<LinkSync, 'state' | 'text'>>;
  writtenIdsByBoardIdBySessionId: Map<string, Map<string, Set<string>>>;
  writerByElementIdByBoardId: Map<string, Map<string, string>>;
  whenLoaded: () => Promise<void>;
  setLoaded: (promise: Promise<void>) => void;
}

const noSessionActedFor: SessionActedForOf = () => null;
const noPutRefusal: PutRefusalCheck = () => null;

function changeActedFor(change: BoardChange, sessionId: string | null): BoardChange {
  return sessionId === null ? change : { ...change, forSessionId: sessionId };
}

function linkSessionOf(board: Board, elementId: string | null): string | null {
  const element = elementId === null ? undefined : board.elements.get(elementId);
  const link = element?.kind === 'box' ? element.media?.link : null;
  return link ? link.sessionId ?? board.codeSessionId : null;
}

function isProjectFolderPresent(projectPath: string): Promise<boolean> {
  return fsp.stat(projectPath).then((stats) => stats.isDirectory(), () => false);
}

function elementIdsNamedBy(op: Op): string[] {
  switch (op.op) {
    case 'add': return [op.element.id];
    case 'board': return [];
    case 'align': return op.ids;
    case 'order': return op.ids;
    default: return [op.id];
  }
}

function refusal(status: number, error: string): WhiteboardReply {
  return { status, body: { ok: false, error } };
}

function withUnloadedNote(note: string, unloaded: readonly UnloadedReference[]): string {
  const unloadedText = unloadedNote(unloaded);
  return unloadedText === null ? note : `${note}. ${unloadedText}`;
}

function boardSnapshotOf(board: Board): Board {
  return { ...board, elements: board.elements.copy() };
}

function mediaOfBoxIn(board: Board, boxId: string): BoxMedia | null {
  const element = board.elements.get(boxId);
  return element?.kind === 'box' ? element.media : null;
}

function operatorReplyOf(reply: WhiteboardReply): OperatorReply {
  if (!reply.body.ok) return { ok: false, error: reply.body.error };
  const patch = { ...(reply.patch ? { patch: reply.patch } : {}), ...(reply.restoreWarnings ? { warnings: reply.restoreWarnings } : {}) };
  if ('board' in reply.body && 'changes' in reply.body && !('outline' in reply.body)) return { ok: true, error: null, board: reply.body.board, ...patch };
  if ('board' in reply.body) return { ok: true, error: null, summary: reply.body.board, ...patch };
  return { ok: true, error: null, ...patch };
}

function createWhiteboardContext({
  boardsRoot, broadcastControl = () => {}, now = clock.nowMs, newBoardId = () => crypto.randomUUID(), logger = console, codeContextOf = () => null, projectOf = () => null, parentIdOf = () => null, onBoardNamedProvisionally = () => {}, reportBoardOpened = () => {}, drawPage = null, dashboardOrigin = null, displayAssetIds = () => new Set(),
}: WhiteboardWiringOptions): WhiteboardWiringContext {
  const recordsByBoardId = new Map<string, BoardRecord>();
  const deletedBoardIds = new Set<string>();
  const unloadedBoardIds = new Set<string>();
  const loadingByBoardId = new Map<string, Promise<RecordLoad>>();
  const openStepLogs = createOpenStepLogs(logger, reportBoardOpened);
  const assets = createWhiteboardAssetStore({ boardsRoot, logger, now, drawPage });
  const store = createBoardStore(boardsRoot);
  const tiles = createBoardTileService({
    boardOf: (boardId) => (unloadedBoardIds.has(boardId) ? null : recordsByBoardId.get(boardId)?.board ?? null),
    unloadedBoardOf: (boardId) => (unloadedBoardIds.has(boardId) ? recordsByBoardId.get(boardId)?.board ?? null : null),
    layoutCachePath: path.join(boardsRoot, LAYOUT_CACHE_FILENAME),
    logger,
    onSavedLayoutWritten: openStepLogs.logSavedLayoutWritten,
    broadcastAgentChange: (message) => broadcastControl(message),
  });
  let loadedPromise: Promise<void> = Promise.resolve();
  return {
    boardsRoot, broadcastControl, now, newBoardId, logger, codeContextOf, projectOf, parentIdOf, onBoardNamedProvisionally, dashboardOrigin, displayAssetIds,
    recordsByBoardId, deletedBoardIds, unloadedBoardIds, loadingByBoardId,
    writeQueue: createKeyedSerialQueue(), globalBoardQueue: createSerialQueue(), store, assets, tiles, openStepLogs,
    linkStateByBoardId: new Map(), writtenIdsByBoardIdBySessionId: new Map(), writerByElementIdByBoardId: new Map(),
    whenLoaded: () => loadedPromise,
    setLoaded: (promise) => { loadedPromise = promise; },
  };
}

export {
  BOARD_FILE_EXTENSION, DAMAGED_BOARD_TEXT, DELETED_BOARD_TEXT, GLIMMERVOID_AUTHOR, LINK_NOT_SYNCED_TEXT, PUT_GUIDE, RENDERS_FOLDER_NAME, UNREADABLE_BOARD_TEXT, WHITEBOARDS_FOLDER_NAME,
  boardSnapshotOf, changeActedFor, createWhiteboardContext, elementIdsNamedBy, isProjectFolderPresent, linkSessionOf, mediaOfBoxIn, noPutRefusal, noSessionActedFor, operatorReplyOf, refusal, withUnloadedNote,
};
export type {
  AppliedOps, BoardAgentRequest, CommittedReply, OperatorReply, ProvisionalBoardNaming, PutRefusalCheck, RecordChange, RecordLoad, SessionActedForOf, StagedWrite, WhiteboardCaller, WhiteboardLayouts, WhiteboardPort, WhiteboardReply, WhiteboardWiringContext, WhiteboardWiringOptions,
};
