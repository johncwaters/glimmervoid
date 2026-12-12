import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { BOARD_DOC_CAP_BYTES, BOARD_WORKBOOK_MIME, BoardAttachments, BoardSessionAreas, BoardRecord, BOX_ROLES, BoxInput, NOTE_TONES, TEXT_SIZES, WHITEBOARD_LIMITS, boxIdOfEnd } from '../../shared/contracts/whiteboard.ts';
import { caseFoldedPathKey } from '../../shared/paths.ts';
import { boardLinkUrl } from '../../shared/board-link.ts';
import { BOX_SHAPES } from '../../shared/whiteboard-shapes.ts';
import type { Board, BoardChange, BoardRegion, BoardReview, BoardSummary, BoxMedia, Element, MediaLink, Near, LinkStateOfBox, Op, OperatorOp, ReadElement, WhiteboardAgentRequest } from '../../shared/contracts/whiteboard.ts';
import { isCodeMapBoardTitle } from '../../shared/contracts/control/board-session-messages.ts';
import type { OpenBoardAsk } from '../../shared/contracts/control/board-session-messages.ts';
import type { TelemetryEventProperties } from '../../shared/contracts/telemetry.ts';
import type { AgentReplyBodyOf } from '../../shared/contracts/session.ts';
import type { UnsentServerMessageOf } from '../../shared/contracts/control-messages.ts';
import type { DiffBefore, LocatedBoxes, SlideChain, WhiteboardPatch } from '../../shared/contracts/control/whiteboard-messages.ts';
import type { ControlMessageRecord } from '../core/control-replay-core.ts';
import { CODEMAP_AUTHOR, OPERATOR_AUTHOR, createBoard, stageOps, unplacedNearTargetIdsOf } from '../../shared/contracts/whiteboard-ops-core.ts';
import { assetIdOf, assetIdsOf, boardIndexOf } from '../../shared/whiteboard-board-index.ts';
import type { StagedElements } from './board-store-core.ts';
import type { Author, PinPositions } from '../../shared/contracts/whiteboard-ops-core.ts';
import type { Rect } from '../../shared/whiteboard-layout-core.ts';
import { createBoardTileService } from './board-tile-service.ts';
import { forgetBoardRenders } from './board-picture.ts';
import type { PageDrawer } from './page-drawing.ts';
import type { PictureOptions } from '../../mcp/core/board-reading.ts';
import { LAYOUT_CACHE_FILENAME } from './layout-cache.ts';
import type { BoardPictureRead, BoardTileService, LayoutSummary, OpenStepLog, PictureImage } from './board-tile-service.ts';
import { createOpenStepLogs } from './open-step-log.ts';
import type { ChangedElement } from './layout-client.ts';
import { backdropOfBoard, elementPageOf, fitsOnePage } from '../../shared/contracts/whiteboard-tile-core.ts';
import { referencedRefs, reviewBoard } from '../../shared/whiteboard-anchor-core.ts';
import { cappedWarnings } from '../../shared/whiteboard-route-core.ts';
import { readAnchorFileFacts, readChangeFacts } from './whiteboard-anchor-facts.ts';
import type { ChangeMap } from '../../shared/contracts/change-map.ts';
import { planSteps, stepBoxesOf } from '../../shared/whiteboard-plan-core.ts';
import type { PlanStep } from '../../shared/whiteboard-plan-core.ts';
import { DEVICE_NAMES } from '../../shared/whiteboard-devices.ts';
import { ICON_NAMES } from '../../shared/whiteboard-icons.ts';
import {
  attachedBoardNoticeLineFor, upgradedBoardRecord, changesForReader, unreadChangeRefusalOf, shownCardUpdateRefusalOf, changedSinceRefusalOf, connectSession, disconnectSession, boardNoticeFor, markRead, agentPutRefusalOf, extraProjectBoardIdsToArchive, habitWarningsOf, EMPTY_BOARD_ORIGIN, ownShownCardIdsOf, pickShowBoardId, projectBoardIdsInJoinOrder, projectBoardsNoticeFor, recordPut, resolveBoardRef, serverCardPoint, shownBoxOp, SHOWN_BOX_WIDTH, summarizeBoard, isFiledFor, isListedFor, isSameProject,
} from '../core/whiteboard-store-core.ts';
import type { ShownCard } from '../core/whiteboard-store-core.ts';
import type { PrCardFields } from '../core/studio-pr-card-core.ts';
import { BOARD_LAYOUT_CHECK_ID, VERIFICATION_OUTPUT_TAIL_BYTES } from '../../shared/contracts/verification.ts';
import type { CheckOutcome } from '../../shared/contracts/verification.ts';
import { createJsonStateStore, loadJsonStateFile } from '../json-file.ts';
import { createKeyedSerialQueue, createSerialQueue } from '../spawn-gate.ts';
import { errorMessage } from '../../shared/text.ts';
import { unloadedNote } from './page-bundle.ts';
import type { UnloadedReference } from './page-bundle.ts';
import { readPageTitle, SHOWN_SNIFF_BYTES } from '../core/shown-files-core.ts';
import { createWhiteboardAssetStore } from './whiteboard-assets.ts';
import { adoptBoardFileAssets, boardFileBytes, forgetBoardFileExport, parseBoardFile, readBoardFileAt, writeBoardFile } from './board-file.ts';
import { addOpsOf, boardDiffOps, importedElementsOf, nextCopyTitle } from '../core/board-file-core.ts';
import type { BoardContent } from '../core/board-file-core.ts';
import { type LinkRootOf, saveLinkedDoc, syncLinkedBoxes } from './linked-media.ts';
import { createLinkedBoards } from './linked-board.ts';
import type { LinkSync, WatchedFolder } from './linked-board.ts';
import { createWatchDebounce } from '../../detection/watch-debounce.ts';
import type { WatchDebounce } from '../../detection/watch-debounce.ts';
import { createCoalescedTimer } from '../../shared/coalesce-timer.ts';
import { isLinkableMediaKind, linkPathProblem, withServerSyncedHash } from '../../shared/contracts/whiteboard-link-core.ts';
import type { WhiteboardAssetStore } from './whiteboard-assets.ts';
import { createBoardStore } from './board-store-client.ts';
import { BOARD_STORE_FILENAME } from './board-store-core.ts';
import { clock } from '../../shared/clock.ts';

const WHITEBOARDS_FOLDER_NAME = 'whiteboards';
const BOARD_FILE_EXTENSION = '.json';
const BOARD_LAYOUT_BUILT_IN_COMMAND = 'board layout (built in)';
const OWN_CARD_REACH = 1200;
const SESSION_AREA_WIDTH = 2400;
const SESSION_AREA_GAP = 160;
const SESSION_AREA_REACH = 1_000_000;
const SESSION_AREAS_FILENAME = 'session-areas.state';
const MIGRATED_JSON_FOLDER_NAME = 'migrated-json';
const OLDER_READER_PICTURE_GUARD = `boards${BOARD_FILE_EXTENSION}.corrupt-moved-to-boards-sqlite`;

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
  'add --layout to see where every box, wire and label landed, which refs need fixing, which changed files no ref covers and which referenced files the review tab calls worth a look, or run glimmervoid whiteboard render <board> --out board.svg to draw it as the dashboard does.',
].join(' ');

interface WhiteboardCaller {
  id: string;
  name: string;
  project: string;
  cwd?: string;
}

type BoardAgentRequest = Exclude<WhiteboardAgentRequest, { sub: 'run' | 'ask' }>;

interface WhiteboardReply {
  status: number;
  body: AgentReplyBodyOf<'whiteboard'>;
  patch?: WhiteboardPatch;
  restoreWarnings?: string[];
}

type StagedWrite = StagedElements & { restoreWarnings: string[]; commit: () => void };
type CommittedReply = { reply: WhiteboardReply };
type StoredBoardsRead = { state: 'unread' } | { state: 'rereading'; done: Promise<void> } | { state: 'read' };
type LinkedCardFollow = WatchedFolder & { watcher: WatchDebounce; boxIdsByBoardId: Map<string, Set<string>> };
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

const RENDERS_FOLDER_NAME = 'renders';
const EXPORTS_FOLDER_NAME = 'exports';
const ATTACHMENTS_FILENAME = 'session-attachments.state';
const LINK_AUTOSAVE_DELAY_MS = 1000;
const LINK_WATCH_DEBOUNCE_MS = 250;
const LINK_NOT_SYNCED_TEXT = 'Not synced with the folder yet';
const GLIMMERVOID_AUTHOR: Author = Object.freeze({ id: 'glimmervoid', name: 'Glimmervoid' });

type SessionActedForOf = (elementId: string | null) => string | null;

const noSessionActedFor: SessionActedForOf = () => null;

function changeActedFor(change: BoardChange, sessionId: string | null): BoardChange {
  return sessionId === null ? change : { ...change, forSessionId: sessionId };
}

function linkSessionOf(board: Board, elementId: string | null): string | null {
  const element = elementId === null ? undefined : board.elements.get(elementId);
  const link = element?.kind === 'box' ? element.media?.link : null;
  return link ? link.sessionId ?? board.codeSessionId : null;
}
const DELETED_BOARD_TEXT = 'that board was deleted';
const UNREADABLE_BOARD_TEXT = 'that board could not be read from the board store, so nothing changed; try again';
const DAMAGED_BOARD_TEXT = 'that board has stored elements that cannot be read, so nothing changed';
const DAMAGED_ROWS = Symbol('damaged element rows');
const RELEASE_HOLD_MS = 60 * 60_000;
type PutRefusalCheck = (recordBefore: BoardRecord, afterById: ReadonlyMap<string, Element | null>) => string | null;

const noPutRefusal: PutRefusalCheck = () => null;

const ALL_PROSE_MARKDOWN_NOTE = 'This card is all prose, which reads no better on the board than in chat: if it is a plan or context, draw it instead (boxes and wires, a table, a diagram); keep Markdown for a draft the operator reads or edits.';
const MARKDOWN_VISUAL_PATTERN = /^[ \t]*\|.*\|[ \t]*$|!\[[^\]\n]*\]\(|^[ \t]*(```|~~~)|<(img|svg|table|figure)\b/im;

async function isAllProseMarkdown(sourcePath: string): Promise<boolean> {
  const text = await fsp.readFile(sourcePath, 'utf8').catch(() => null);
  return text !== null && !MARKDOWN_VISUAL_PATTERN.test(text.slice(0, BOARD_DOC_CAP_BYTES));
}

const UNREADABLE_LAYOUT_WARNING = 'the board could not be laid out after this put, so its layout warnings are unknown and the dashboard may not show it';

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
  codemapNoticeOf?: (project: string) => string | null;
  studioBoardIdOf?: (sessionId: string) => Promise<string | null>;
  reachesCodeMap?: (sessionId: string) => boolean;
  reportBoardOpened?: (report: TelemetryEventProperties<'board_opened'>) => void;
  drawPage?: PageDrawer | null;
  dashboardOrigin?: (() => string) | null;
  displayAssetIds?: () => ReadonlySet<string>;
}

interface ProvisionalBoardNaming {
  boardId: string;
  provisionalTitle: string;
  sessionId: string;
  cardTitle: string;
  caption: string | null;
}


function isProjectFolderPresent(projectPath: string): Promise<boolean> {
  return fsp.stat(projectPath).then((stats) => stats.isDirectory(), () => false);
}

interface CodeContext {
  root: string;
  buildChangeMap: () => Promise<ChangeMap>;
}

interface ServerCard {
  boxId: string;
  fields: PrCardFields;
  height: number;
  anchorBoxId: string | null;
  ownerSessionId: string;
}

interface WhiteboardPort {
  loaded: Promise<void>;
  assets: WhiteboardAssetStore;
  handleAgent(caller: WhiteboardCaller, request: BoardAgentRequest): Promise<WhiteboardReply>;
  layoutChecksOf(sessionId: string): Promise<CheckOutcome[]>;
  layoutFreshnessOf(sessionId: string): string;
  putWithoutReadCheck(caller: WhiteboardCaller, boardRef: string, ops: readonly Op[]): Promise<WhiteboardReply>;
  putAsks(boardId: string, ops: readonly Op[], author: Author): Promise<WhiteboardReply>;
  putPrCard(boardId: string, card: ServerCard): Promise<WhiteboardReply>;
  openAsksOf(boardId: string): Promise<Omit<OpenBoardAsk, 'askerName' | 'alsoAskedByNames' | 'askerSessionIds'>[]>;
  boardOf(boardId: string): Promise<Board | null>;
  boxRectsOf(boardId: string, boxIds: readonly string[]): Promise<Record<string, Rect>>;
  readPlanBoard(caller: WhiteboardCaller, boardRef: string): Promise<{ ok: true; board: Board; summary: BoardSummary } | { ok: false; reply: WhiteboardReply }>;
  handleOperator: {
    create(title: string, project?: string | null): Promise<OperatorReply>;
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
    exportFile(boardId: string): Promise<{ ok: true; bytes: Buffer; title: string } | { ok: false; status: number; error: string }>;
    importFile(gzipped: Buffer): Promise<WhiteboardReply>;
  };
  retitleProvisionalBoard(boardId: string, provisionalTitle: string, title: string, namedForSessionId: string): Promise<boolean>;
  forgetSession(sessionId: string): Promise<void>;
  forgetClosedSessions(isClosedSession: (sessionId: string) => boolean): Promise<void>;
  fileUnfiledBoards(): Promise<void>;
  followLinkedFolders(): Promise<void>;
  stopFollowingLinkedFolders(): void;
  close(): Promise<void>;
  takeBoardNotice(sessionId: string, sessionProject: string | null): string | null;
  isConnected(sessionId: string): boolean;
  snapshotMessage(): UnsentServerMessageOf<'whiteboards-snapshot'>;
  tiles: Pick<BoardTileService, 'view' | 'forget' | 'operatorViewOf'>;
  layouts: WhiteboardLayouts;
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

function attachedMediaUse(media: BoxMedia): string {
  if (media.kind === 'doc') return 'to show the operator the document, which they can edit and save on the board';
  if (media.mime === BOARD_WORKBOOK_MIME) return 'to show the operator the workbook as a table, which they can open in a read-only grid with a tab per sheet';
  if (media.kind === 'sheet') return 'to show the operator the sheet as a table, which they can open in a grid, edit and save on the board';
  if (media.kind === 'deck') return 'to show the operator the deck, which they open on the board to read slide by slide and download';
  if (media.kind === 'image' || media.hasPreview) return 'to draw it';
  if (media.kind === 'page') return 'to show the operator the live page; whiteboard view and render draw it as the page looks, with no network so keep its scripts in its own files, when this machine has Chrome, Edge, Brave or Chromium installed, else as a labelled placeholder';
  return 'to show it as a labelled placeholder until live playback ships';
}

function parseBoardRecord(raw: unknown): BoardRecord | null {
  const parsed = BoardRecord.safeParse(upgradedBoardRecord(raw));
  return parsed.success ? parsed.data : null;
}

interface AgentFocus {
  region: BoardRegion;
  operatorView: BoardRegion | null;
}

type PageStart = { ok: true; offset: number } | { ok: false; reply: WhiteboardReply };
type RecordLoad = { ok: true; record: BoardRecord } | { ok: false; reply: WhiteboardReply };

function boardSnapshotOf(board: Board): Board {
  return { ...board, elements: board.elements.copy() };
}

function isWholeBoardRead(board: Board, request: Extract<WhiteboardAgentRequest, { sub: 'get' }>): boolean {
  if (request.whole === true) return true;
  return request.region === undefined && request.cursor === undefined && fitsOnePage(board);
}

function pageStartOf(board: Board, cursor: string | undefined): PageStart {
  if (cursor === undefined) return { ok: true, offset: 0 };
  const [cursorVersion, cursorOffset] = cursor.split('.').map(Number);
  if (cursorVersion !== board.version) return { ok: false, reply: refusal(409, `the board changed since that page (it was version ${cursorVersion}, now ${board.version}), so its cursor no longer lines up; read again without cursor`) };
  return { ok: true, offset: cursorOffset ?? 0 };
}

function pageReplyOf(board: Board, elementIds: readonly string[], offset: number): { elements: ReadElement[]; nextCursor: string | null } {
  const { elements, nextOffset } = elementPageOf(board, elementIds, offset);
  return { elements, nextCursor: nextOffset === null ? null : `${board.version}.${nextOffset}` };
}

function operatorReplyOf(reply: WhiteboardReply): OperatorReply {
  if (!reply.body.ok) return { ok: false, error: reply.body.error };
  const patch = { ...(reply.patch ? { patch: reply.patch } : {}), ...(reply.restoreWarnings ? { warnings: reply.restoreWarnings } : {}) };
  if ('board' in reply.body && 'changes' in reply.body && !('outline' in reply.body)) return { ok: true, error: null, board: reply.body.board, ...patch };
  if ('board' in reply.body) return { ok: true, error: null, summary: reply.body.board, ...patch };
  return { ok: true, error: null, ...patch };
}

function createWhiteboardWiring({
  boardsRoot, broadcastControl = () => {}, now = clock.nowMs, newBoardId = () => crypto.randomUUID(), logger = console, codeContextOf = () => null, projectOf = () => null, parentIdOf = () => null, onBoardNamedProvisionally = () => {}, codemapNoticeOf = () => null, studioBoardIdOf = () => Promise.resolve(null), reachesCodeMap = () => true, reportBoardOpened = () => {}, drawPage = null, dashboardOrigin = null, displayAssetIds = () => new Set(),
}: WhiteboardWiringOptions): WhiteboardPort {
  const recordsByBoardId = new Map<string, BoardRecord>();
  const linkedFolderKeeperIdByKey = new Map<string, string>();
  const announcedVersionByBoardIdBySessionId = new Map<string, Map<string, number>>();
  const attachedBoardIdBySessionId = new Map<string, string>();
  const latestAttachmentTicketBySessionId = new Map<string, number>();
  let attachmentTicketCount = 0;
  const attachmentStore = createJsonStateStore({
    name: 'board attachments', filePath: path.join(boardsRoot, ATTACHMENTS_FILENAME),
    parse: (raw) => BoardAttachments.safeParse(raw).data ?? null,
    adopt: (loadedAttachments) => {
      for (const [sessionId, boardId] of Object.entries(loadedAttachments ?? {})) attachedBoardIdBySessionId.set(sessionId, boardId);
    },
    warn: (message, fields) => logger.warn(`[whiteboard] ${message} ${JSON.stringify(fields)}`),
  });
  const attachmentWriteQueue = createSerialQueue();
  const announcedAttachedBoardIdBySessionId = new Map<string, string>();
  const deletedBoardIds = new Set<string>();
  const writeQueue = createKeyedSerialQueue();
  const projectJoinQueue = createKeyedSerialQueue();
  const areaLeftByRootSessionIdByBoardId = new Map<string, Map<string, number>>();
  const rootIdBySessionId = new Map<string, string>();
  const sessionAreaStore = createJsonStateStore({
    name: 'board session areas', filePath: path.join(boardsRoot, SESSION_AREAS_FILENAME),
    parse: (raw) => BoardSessionAreas.safeParse(raw).data ?? null,
    adopt: (loadedAreas) => {
      for (const [boardId, areaLefts] of Object.entries(loadedAreas?.areaLeftByRootSessionIdByBoardId ?? {})) areaLeftByRootSessionIdByBoardId.set(boardId, new Map(Object.entries(areaLefts)));
      for (const [sessionId, rootId] of Object.entries(loadedAreas?.rootIdBySessionId ?? {})) rootIdBySessionId.set(sessionId, rootId);
    },
    warn: (message, fields) => logger.warn(`[whiteboard] ${message} ${JSON.stringify(fields)}`),
  });
  const sessionAreaWriteQueue = createSerialQueue();
  const assets = createWhiteboardAssetStore({ boardsRoot, logger, now, drawPage });
  const store = createBoardStore(boardsRoot);
  const unloadedBoardIds = new Set<string>();
  const loadingByBoardId = new Map<string, Promise<RecordLoad>>();
  const openStepLogs = createOpenStepLogs(logger, reportBoardOpened);
  const linkedBoards = createLinkedBoards({ boardsRoot, assets, logger });
  const linkStateByBoardId = new Map<string, Pick<LinkSync, 'state' | 'text'>>();
  const linkAutosaveByBoardId = new Map<string, ReturnType<typeof createCoalescedTimer>>();
  const linkWatchByBoardId = new Map<string, WatchedFolder & { watcher: WatchDebounce }>();
  const linkFollowingStop = new AbortController();
  const linkedCardFollowByFolder = new Map<string, LinkedCardFollow>();
  const linkedCardFollowQueueByBoardId = new Map<string, Promise<void>>();
  const tiles = createBoardTileService({
    boardOf: (boardId) => (unloadedBoardIds.has(boardId) ? null : recordsByBoardId.get(boardId)?.board ?? null),
    unloadedBoardOf: (boardId) => (unloadedBoardIds.has(boardId) ? recordsByBoardId.get(boardId)?.board ?? null : null),
    layoutCachePath: path.join(boardsRoot, LAYOUT_CACHE_FILENAME),
    logger,
    onSavedLayoutWritten: openStepLogs.logSavedLayoutWritten,
    broadcastAgentChange: (message) => broadcastControl(message),
  });
  const agentFocusBySessionId = new Map<string, Map<string, AgentFocus>>();
  const writtenIdsByBoardIdBySessionId = new Map<string, Map<string, Set<string>>>();
  const writerByElementIdByBoardId = new Map<string, Map<string, string>>();
  const pagedFocusBySessionId = new Map<string, Map<string, BoardRegion>>();
  let isEveryBoardLoaded = true;
  let storedBoardsRead: StoredBoardsRead = { state: 'unread' };
  const loaded = Promise.all([loadBoards(), assets.loaded, attachmentStore.load(), sessionAreaStore.load()]).then(sweepUnusedAssets).then(() => {});

  async function sweepUnusedAssets(): Promise<number> {
    if (!isEveryBoardLoaded) return 0;
    const storedAssetIds = await store.assetIds().catch((error: unknown) => {
      logger.warn(`[whiteboard] board pictures are kept, not cleared, while the stored boards cannot be read: ${errorMessage(error)}`);
      return null;
    });
    if (!storedAssetIds) return 0;
    const loadedRecords = [...recordsByBoardId.values()].filter((record) => !unloadedBoardIds.has(record.board.id));
    return assets.sweep(new Set([...storedAssetIds, ...displayAssetIds(), ...loadedRecords.flatMap((record) => [...assetIdsOf(record.board)])]));
  }

  function loadedRecordOf(boardId: string, openSteps?: OpenStepLog): Promise<RecordLoad> {
    const record = recordsByBoardId.get(boardId);
    if (!record) return Promise.resolve({ ok: false, reply: refusal(404, DELETED_BOARD_TEXT) });
    if (!unloadedBoardIds.has(boardId)) return Promise.resolve({ ok: true, record });
    const loading = loadingByBoardId.get(boardId) ?? loadElementsOf(record, openSteps);
    loadingByBoardId.set(boardId, loading);
    return loading;
  }

  async function loadElementsOf(head: BoardRecord, openSteps?: OpenStepLog): Promise<RecordLoad> {
    const boardId = head.board.id;
    const stored = await store.loadElements(head, openSteps?.mark).then((record) => record ?? DAMAGED_ROWS, (error: unknown) => {
      logger.warn(`[whiteboard] board ${boardId} could not be read: ${errorMessage(error)}`);
      return null;
    });
    loadingByBoardId.delete(boardId);
    const current = recordsByBoardId.get(boardId);
    if (!current) return { ok: false, reply: refusal(404, DELETED_BOARD_TEXT) };
    if (!unloadedBoardIds.has(boardId)) return { ok: true, record: current };
    if (!stored) return { ok: false, reply: refusal(503, UNREADABLE_BOARD_TEXT) };
    if (stored === DAMAGED_ROWS) {
      logger.warn(`[whiteboard] board ${boardId} has stored elements that cannot be parsed, so it refuses reads and edits`);
      return { ok: false, reply: refusal(500, DAMAGED_BOARD_TEXT) };
    }
    const record = { ...current, board: { ...current.board, elements: stored.board.elements } };
    recordsByBoardId.set(boardId, record);
    unloadedBoardIds.delete(boardId);
    return { ok: true, record };
  }

  function keepPicturesWhileUnloaded(filename: string): void {
    isEveryBoardLoaded = false;
    logger.warn(`[whiteboard] board pictures are kept, not cleared, while ${filename} is not loaded`);
  }

  async function loadBoards(): Promise<void> {
    const stored = await store.loadHeads().catch((error: unknown) => {
      logger.warn(`[whiteboard] the board store could not be read: ${errorMessage(error)}`);
      return null;
    });
    if (!stored) {
      keepPicturesWhileUnloaded(boardsRoot);
      return;
    }
    await fsp.writeFile(path.join(boardsRoot, OLDER_READER_PICTURE_GUARD), '', { mode: 0o600 }).catch((error: unknown) => {
      logger.warn(`[whiteboard] an older Glimmervoid started on ${boardsRoot} could clear board pictures: ${errorMessage(error)}`);
    });
    for (const record of stored.records) {
      recordsByBoardId.set(record.board.id, record);
      unloadedBoardIds.add(record.board.id);
    }
    for (const boardId of stored.unreadableBoardIds) keepPicturesWhileUnloaded(`board ${boardId}`);
    const elementWriters = await store.elementWriters().catch((error: unknown) => {
      logger.warn(`[whiteboard] who wrote each board element could not be read, so the board layout check forgets writes from before this start: ${errorMessage(error)}`);
      return [];
    });
    for (const { boardId, elementId, writtenBy } of elementWriters) noteElementWriter(boardId, elementId, writtenBy);
    await migrateJsonBoards();
    await archiveExtraProjectBoards();
    storedBoardsRead = { state: 'read' };
  }

  async function archiveExtraProjectBoards(): Promise<void> {
    const nowMs = now();
    const extraBoardIds = extraProjectBoardIdsToArchive(recordsByBoardId.values(), nowMs);
    if (extraBoardIds.length === 0) return;
    await Promise.all(extraBoardIds.map((boardId) => changeHead(boardId, (current) => (current.board.archivedAt === null ? { ...current, board: { ...current.board, archivedAt: nowMs } } : current))));
  }

  async function migrateJsonBoards(): Promise<void> {
    const filenames = await fsp.readdir(boardsRoot).catch((error: NodeJS.ErrnoException): string[] | null => (error.code === 'ENOENT' ? [] : null));
    if (filenames === null) {
      keepPicturesWhileUnloaded(boardsRoot);
      return;
    }
    const migratedFilenames: string[] = [];
    const importedRecords: BoardRecord[] = [];
    for (const filename of filenames) {
      if (filename === OLDER_READER_PICTURE_GUARD) continue;
      if (filename.includes(`${BOARD_FILE_EXTENSION}.corrupt-`) || filename.startsWith(`${BOARD_STORE_FILENAME}.corrupt-`)) keepPicturesWhileUnloaded(filename);
      if (!filename.endsWith(BOARD_FILE_EXTENSION)) continue;
      const outcome = await loadJsonStateFile({ filePath: path.join(boardsRoot, filename), parse: parseBoardRecord });
      if (outcome.status === 'loaded' && `${outcome.value.board.id}${BOARD_FILE_EXTENSION}` === filename) {
        migratedFilenames.push(filename);
        if (!recordsByBoardId.has(outcome.value.board.id)) importedRecords.push(outcome.value);
        continue;
      }
      if (outcome.status === 'missing') continue;
      logger.warn(`[whiteboard] ${filename} was not loaded: ${outcome.status}`);
      keepPicturesWhileUnloaded(filename);
    }
    if (migratedFilenames.length === 0) return;
    try {
      await store.saveMany(importedRecords);
    } catch (error) {
      logger.warn(`[whiteboard] ${importedRecords.length} board file(s) could not be moved into the board store: ${errorMessage(error)}`);
      keepPicturesWhileUnloaded(MIGRATED_JSON_FOLDER_NAME);
      return;
    }
    for (const record of importedRecords) recordsByBoardId.set(record.board.id, record);
    await moveMigratedFiles(migratedFilenames);
  }

  async function moveMigratedFiles(filenames: readonly string[]): Promise<void> {
    const migratedRoot = path.join(boardsRoot, MIGRATED_JSON_FOLDER_NAME);
    const isFolderReady = await fsp.mkdir(migratedRoot, { recursive: true, mode: 0o700 }).then(() => true, (error: unknown) => {
      logger.warn(`[whiteboard] ${filenames.length} board file(s) are in the board store but stayed in place: ${errorMessage(error)}`);
      return false;
    });
    if (!isFolderReady) return;
    for (const filename of filenames) {
      await fsp.rename(path.join(boardsRoot, filename), path.join(migratedRoot, filename)).catch((error: unknown) => {
        logger.warn(`[whiteboard] ${filename} is in the board store but stayed in place: ${errorMessage(error)}`);
      });
    }
  }

  function snapshotMessage(): UnsentServerMessageOf<'whiteboards-snapshot'> {
    return { type: 'whiteboards-snapshot', boards: [...recordsByBoardId.values()].map((record) => summaryOf(record, now())) };
  }

  function summaryOf(record: BoardRecord, nowMs: number): BoardSummary {
    const { link } = record.board;
    const linkState = linkStateByBoardId.get(record.board.id) ?? { state: 'file-ahead' as const, text: LINK_NOT_SYNCED_TEXT };
    return summarizeBoard(record, nowMs, link === null ? null : { path: link, ...linkState });
  }

  function noteLinkState(boardId: string, synced: Pick<LinkSync, 'state' | 'text'>): void {
    const previous = linkStateByBoardId.get(boardId);
    linkStateByBoardId.set(boardId, { state: synced.state, text: synced.text });
    if (previous?.state === synced.state && previous.text === synced.text) return;
    if (synced.state === 'broken') logger.warn(`[whiteboard] board ${boardId} cannot sync with its linked folder: ${synced.text}`);
    broadcastControl(snapshotMessage());
  }

  function forgetLink(boardId: string): void {
    linkAutosaveByBoardId.get(boardId)?.cancel();
    linkAutosaveByBoardId.delete(boardId);
    linkWatchByBoardId.get(boardId)?.watcher.stop();
    linkWatchByBoardId.delete(boardId);
    linkStateByBoardId.delete(boardId);
    void linkedBoards.forgetBase(boardId);
  }

  function scheduleLinkSync(boardId: string): void {
    if (linkFollowingStop.signal.aborted) return;
    const existing = linkAutosaveByBoardId.get(boardId);
    if (existing) {
      existing.schedule();
      return;
    }
    const timer = createCoalescedTimer({ mode: 'trailing', delayMs: LINK_AUTOSAVE_DELAY_MS, run: () => void syncLinkedFolder(boardId) });
    linkAutosaveByBoardId.set(boardId, timer);
    timer.schedule();
  }

  async function watchLinkedFolder(board: Board): Promise<void> {
    const target = await linkedBoards.watchedFolderOf(board, linkRootOf(board));
    if (linkFollowingStop.signal.aborted || deletedBoardIds.has(board.id)) return;
    const current = linkWatchByBoardId.get(board.id);
    if (current?.watcher.active && current.folder === target?.folder && current.inode === target.inode) return;
    current?.watcher.stop();
    linkWatchByBoardId.delete(board.id);
    if (target === null) return;
    const watcher = createWatchDebounce({ onChange: () => void syncLinkedFolder(board.id), debounceMs: LINK_WATCH_DEBOUNCE_MS });
    if (!watcher.watch(target.folder)) return;
    linkWatchByBoardId.set(board.id, { ...target, watcher });
    watcher.fire();
  }

  function linkedCardFoldersOf(root: string, media: BoxMedia & { link: MediaLink }): string[] {
    const pageFolder = path.dirname(path.resolve(root, media.link.path));
    if (media.kind !== 'page') return [pageFolder];
    const memberFolders = assets.memberPathsOf(media.asset).map((memberPath) => path.dirname(path.resolve(pageFolder, memberPath)));
    return [...new Set([pageFolder, ...memberFolders])];
  }

  function linkedCardBoxIdsByFolderOf(board: Board): Map<string, { root: string; boxIds: Set<string> }> {
    const cardsByFolder = new Map<string, { root: string; boxIds: Set<string> }>();
    const rootOfLink = linkRootsOf(board);
    for (const boxId of boardIndexOf(board.elements).linkedBoxIds) {
      const element = board.elements.get(boxId);
      const media = element?.kind === 'box' ? element.media : null;
      const root = media?.link ? rootOfLink(media.link) : null;
      if (!media?.link || root === null) continue;
      for (const folder of linkedCardFoldersOf(root, { ...media, link: media.link })) {
        const cards = cardsByFolder.get(folder) ?? { root, boxIds: new Set<string>() };
        cards.boxIds.add(boxId);
        cardsByFolder.set(folder, cards);
      }
    }
    return cardsByFolder;
  }

  async function nearestWatchableFolderOf(folder: string, root: string): Promise<WatchedFolder | null> {
    for (let candidate = folder; candidate === root || candidate.startsWith(`${root}${path.sep}`); candidate = path.dirname(candidate)) {
      const stat = await fsp.stat(candidate).catch(() => null);
      if (stat?.isDirectory()) return { folder: candidate, inode: stat.ino };
    }
    return null;
  }

  function linkedCardFollowOf(target: WatchedFolder): { follow: LinkedCardFollow; isNew: boolean } | null {
    const current = linkedCardFollowByFolder.get(target.folder);
    if (current?.watcher.active && current.inode === target.inode) return { follow: current, isNew: false };
    current?.watcher.stop();
    linkedCardFollowByFolder.delete(target.folder);
    const boxIdsByBoardId = current?.boxIdsByBoardId ?? new Map<string, Set<string>>();
    const watcher = createWatchDebounce({
      onChange: () => {
        for (const [boardId, boxIds] of boxIdsByBoardId) void syncLinkedCards(boardId, boxIds).then(() => refollowLinkedCards(boardId));
      },
      debounceMs: LINK_WATCH_DEBOUNCE_MS,
    });
    if (!watcher.watch(target.folder)) return null;
    const follow = { ...target, watcher, boxIdsByBoardId };
    linkedCardFollowByFolder.set(target.folder, follow);
    return { follow, isNew: true };
  }

  function refollowLinkedCards(boardId: string): Promise<void> {
    const record = unloadedBoardIds.has(boardId) ? null : recordsByBoardId.get(boardId);
    return record ? followLinkedCards(record.board) : Promise.resolve();
  }

  function followLinkedCards(board: Board): Promise<void> {
    const previous = linkedCardFollowQueueByBoardId.get(board.id) ?? Promise.resolve();
    const next = previous.then(() => followLinkedCardsNow(board));
    linkedCardFollowQueueByBoardId.set(board.id, next);
    void next.then(() => {
      if (linkedCardFollowQueueByBoardId.get(board.id) === next) linkedCardFollowQueueByBoardId.delete(board.id);
    });
    return next;
  }

  async function followLinkedCardsNow(board: Board): Promise<void> {
    const boxIdsByWatchedFolder = new Map<string, { target: WatchedFolder; boxIds: Set<string> }>();
    for (const [folder, { root, boxIds }] of linkedCardBoxIdsByFolderOf(board)) {
      const target = await nearestWatchableFolderOf(folder, root);
      if (target === null) continue;
      const watched = boxIdsByWatchedFolder.get(target.folder) ?? { target, boxIds: new Set<string>() };
      for (const boxId of boxIds) watched.boxIds.add(boxId);
      boxIdsByWatchedFolder.set(target.folder, watched);
    }
    if (linkFollowingStop.signal.aborted || deletedBoardIds.has(board.id)) return;
    for (const [folder, follow] of linkedCardFollowByFolder) {
      if (!boxIdsByWatchedFolder.has(folder)) follow.boxIdsByBoardId.delete(board.id);
    }
    for (const { target, boxIds } of boxIdsByWatchedFolder.values()) {
      const opened = linkedCardFollowOf(target);
      if (!opened) continue;
      const isNewBoard = !opened.follow.boxIdsByBoardId.has(board.id);
      opened.follow.boxIdsByBoardId.set(board.id, boxIds);
      if (opened.isNew || isNewBoard) opened.follow.watcher.fire();
    }
    stopIdleLinkedCardFollows();
  }

  function stopFollowingLinkedCardsOf(boardId: string): void {
    for (const follow of linkedCardFollowByFolder.values()) follow.boxIdsByBoardId.delete(boardId);
    stopIdleLinkedCardFollows();
  }

  function stopIdleLinkedCardFollows(): void {
    for (const [folder, follow] of linkedCardFollowByFolder) {
      if (follow.boxIdsByBoardId.size > 0) continue;
      follow.watcher.stop();
      linkedCardFollowByFolder.delete(folder);
    }
  }

  async function followLoadedLinkedCards(boardId: string): Promise<void> {
    const loading = await loadedRecordOf(boardId);
    if (loading.ok) await followLinkedCards(loading.record.board);
  }

  async function followLinkedFolders(): Promise<void> {
    await loaded;
    await Promise.all([...recordsByBoardId.values()].filter((record) => linkRootOf(record.board) !== null).map((record) => followLoadedLinkedCards(record.board.id)));
    const linkedBoardIds = [...recordsByBoardId.values()].filter((record) => record.board.link !== null).map((record) => record.board.id);
    await Promise.all(linkedBoardIds.map((boardId) => syncLinkedFolder(boardId)));
  }

  function stopFollowingLinkedFolders(): void {
    linkFollowingStop.abort();
    for (const timer of linkAutosaveByBoardId.values()) timer.cancel();
    linkAutosaveByBoardId.clear();
    for (const { watcher } of linkWatchByBoardId.values()) watcher.stop();
    linkWatchByBoardId.clear();
    for (const { watcher } of linkedCardFollowByFolder.values()) watcher.stop();
    linkedCardFollowByFolder.clear();
  }

  async function close(): Promise<void> {
    stopFollowingLinkedFolders();
    await loaded.catch(() => {});
    if (storedBoardsRead.state === 'rereading') await storedBoardsRead.done.catch(() => {});
    await Promise.all([store.close(), tiles.close()]);
  }

  async function syncLinkedFolder(boardId: string): Promise<void> {
    if (linkFollowingStop.signal.aborted) return;
    const record = recordsByBoardId.get(boardId);
    if (!record || record.board.link === null) return;
    let syncedBoard: Board | null = null;
    let syncedState: Pick<LinkSync, 'state' | 'text'> | null = null;
    let settleFolder: LinkSync['settle'] = null;
    const reply = await changeRecord(boardId, async (current) => {
      syncedBoard = current.board;
      const keeper = boardKeepingLinkedFolderOf(current.board);
      if (keeper) {
        syncedState = { state: 'broken', text: `The board ${keeper.title} already keeps this folder, so this board does not write to it; link this board to another folder` };
        return { ok: false, reply: refusal(409, syncedState.text) };
      }
      const synced = await linkedBoards.syncBoard(current.board, linkRootOf(current.board));
      if (synced === null) return { ok: false, reply: refusal(409, 'the board is not linked to a folder') };
      if (synced.isFolderChangedMeanwhile) scheduleLinkSync(boardId);
      syncedState = synced;
      settleFolder = synced.settle;
      const ops = synced.content === null ? [] : boardDiffOps(current.board, synced.content);
      if (ops.length === 0) return { ok: true, record: current, reply: { status: 200, body: { ok: true, version: current.board.version } } };
      const applied = await applyOpsToRecord(current, ops, OPERATOR_AUTHOR, { isAuthoring: false });
      if (!applied.ok) {
        syncedState = { state: 'broken', text: `The folder's board could not be applied: ${applied.error}` };
        return { ok: false, reply: refusal(400, applied.error) };
      }
      syncedBoard = applied.record.board;
      return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, version: applied.record.board.version } }, patch: applied.patch, staged: applied.staged };
    });
    const settledState = settleFolder && reply.status === 200 ? await settledLinkState(boardId, settleFolder) : linkStateAfterReply(reply, syncedState);
    if (deletedBoardIds.has(boardId)) return;
    if (syncedBoard) await watchLinkedFolder(syncedBoard);
    if (settledState) noteLinkState(boardId, settledState);
  }

  function linkStateAfterReply(reply: WhiteboardReply, syncedState: Pick<LinkSync, 'state' | 'text'> | null): Pick<LinkSync, 'state' | 'text'> | null {
    if (reply.status === 200 || syncedState === null || syncedState.state === 'broken') return syncedState;
    const refusalText = 'error' in reply.body ? String(reply.body.error) : `status ${reply.status}`;
    return { state: 'broken', text: `The board could not take its folder: ${refusalText}` };
  }

  async function settledLinkState(boardId: string, settle: () => Promise<LinkSync>): Promise<LinkSync | null> {
    const settled = await writeQueue.run(boardId, async () => {
      if (deletedBoardIds.has(boardId)) return null;
      try {
        return await settle();
      } catch (error) {
        return { state: 'broken' as const, text: `The linked folder could not be written: ${errorMessage(error)}`, content: null, isFolderChangedMeanwhile: false, settle: null };
      }
    });
    if (settled?.isFolderChangedMeanwhile) scheduleLinkSync(boardId);
    return settled;
  }

  function linkChangeAfterCommit(before: Board, after: Board): void {
    void followLinkedCards(after);
    if (before.link !== after.link) forgetLink(after.id);
    if (after.link === null) return;
    scheduleLinkSync(after.id);
  }

  function broadcastSummariesIfChanged(before: BoardRecord | null, after: BoardRecord | null): void {
    const summaryBefore = before ? JSON.stringify(summaryOf(before, now())) : null;
    const summaryAfter = after ? JSON.stringify(summaryOf(after, now())) : null;
    if (summaryBefore === summaryAfter) return;
    broadcastControl(snapshotMessage());
  }

  async function saveRecordInSlot(current: BoardRecord, next: BoardRecord, staged: StagedWrite | null): Promise<boolean> {
    const boardId = current.board.id;
    try {
      await store.save(current, next, staged);
    } catch (error) {
      logger.warn(`[whiteboard] board ${boardId} could not be saved: ${errorMessage(error)}`);
      return false;
    }
    staged?.commit();
    if (staged) noteStagedWriters(boardId, staged);
    const latest = recordsByBoardId.get(boardId);
    const isLoadedMeanwhile = latest !== undefined && latest !== current && next.board.elements === current.board.elements;
    recordsByBoardId.set(boardId, isLoadedMeanwhile ? { ...next, board: { ...next.board, elements: latest.board.elements } } : next);
    return true;
  }
  function elementChangesOf(staged: StagedWrite): ChangedElement[] | null {
    if (staged.reslottedFollowers.length > 0) return null;
    return Object.entries(staged.diff.elements).map(([id, change]) => ({ id, after: staged.afterById.get(id) ?? null, isAppended: change[0] === 'put' }));
  }

  function changeRecord(boardId: string, change: (record: BoardRecord) => RecordChange | Promise<RecordChange>): Promise<WhiteboardReply> {
    return writeQueue.run(boardId, async () => {
      const loading = await loadedRecordOf(boardId);
      if (!loading.ok) return loading.reply;
      const current = loading.record;
      await tiles.hold(current.board);
      const outcome = await change(current);
      if (!outcome.ok) return outcome.reply;
      if (outcome.record === current) return outcome.reply;
      const elementChanges = outcome.staged ? elementChangesOf(outcome.staged) : null;
      const isSaved = await saveRecordInSlot(current, outcome.record, outcome.staged ?? null);
      if (!isSaved) return refusal(500, 'the board could not be saved, so nothing changed');
      const isBoardChanged = outcome.record.board !== current.board;
      const layout = isBoardChanged ? await tiles.advance(outcome.record.board, elementChanges, outcome.patch?.author ?? null) : null;
      const committed = outcome.replyAfterCommit?.(outcome.record, layout) ?? { reply: outcome.reply };
      linkChangeAfterCommit(current.board, outcome.record.board);
      broadcastSummariesIfChanged(current, outcome.record);
      return outcome.patch ? { ...committed.reply, patch: outcome.patch } : committed.reply;
    });
  }

  function findBoardId(ref: string, callerProject: string | null): { ok: true; boardId: string } | { ok: false; reply: WhiteboardReply } {
    if (deletedBoardIds.has(ref)) return { ok: false, reply: refusal(404, DELETED_BOARD_TEXT) };
    const byId = recordsByBoardId.get(ref);
    if (byId) return { ok: true, boardId: byId.board.id };
    const searched = [...recordsByBoardId.values()].filter((record) => callerProject === null || isFiledFor(record, callerProject));
    const resolved = resolveBoardRef(searched.map((record) => record.board), ref);
    if ('error' in resolved) return { ok: false, reply: refusal(404, resolved.error) };
    return { ok: true, boardId: resolved.id };
  }

  async function findActiveProjectBoardId(project: string): Promise<{ ok: true; boardId: string | null } | { ok: false; reply: WhiteboardReply }> {
    const boardIds = projectBoardIdsInJoinOrder(recordsByBoardId.values(), project, now());
    for (const boardId of boardIds) {
      const loading = await loadedRecordOf(boardId);
      if (!loading.ok && loading.reply.status === 503) return { ok: false, reply: loading.reply };
      if (!loading.ok) continue;
      const studioLookup = await isStudioBoardOfAnyone(loading.record).then((isStudioBoard) => ({ isStudioBoard, error: null }), (error: unknown) => ({ isStudioBoard: false, error: errorMessage(error) }));
      if (studioLookup.error !== null) return { ok: false, reply: refusal(503, `whether board "${loading.record.board.title}" is a code map could not be read (${studioLookup.error}), so nothing changed; try again`) };
      if (studioLookup.isStudioBoard) continue;
      return { ok: true, boardId };
    }
    return { ok: true, boardId: null };
  }

  async function createBoardFor(creator: WhiteboardCaller | null, title: string, alsoConnectedSessionIds: readonly string[] = [], explicitProject: string | null = null): Promise<WhiteboardReply> {
    const project = isCodeMapBoardTitle(title) ? null : (explicitProject ?? creator?.project ?? null);
    if (project !== null) {
      const existing = await findActiveProjectBoardId(project);
      if (!existing.ok) return existing.reply;
      if (existing.boardId !== null) {
        if (creator) return connectBoard(existing.boardId, creator.id, project, { isAutoJoin: true, alsoConnectedSessionIds });
        const existingRecord = recordsByBoardId.get(existing.boardId);
        if (existingRecord) return { status: 200, body: { ok: true, board: summaryOf(existingRecord, now()), note: PUT_GUIDE } };
      }
    }
    const boardId = newBoardId();
    const nowMs = now();
    const connectedSessionIds = creator ? [creator.id, ...alsoConnectedSessionIds] : [...alsoConnectedSessionIds];
    const cursorBySessionId: Record<string, number> = Object.fromEntries(connectedSessionIds.map((sessionId) => [sessionId, 0]));
    const board = createBoard({ id: boardId, title, nowMs, codeSessionId: creator?.id ?? null, project });
    const record: BoardRecord = { board, log: [], cursorBySessionId, createdBy: creator?.id ?? null };
    return saveNewRecord(record, 'created', PUT_GUIDE);
  }

  function rereadStoredBoards(): void {
    if (storedBoardsRead.state !== 'unread') return;
    const done = loadBoards().finally(() => {
      if (storedBoardsRead.state === 'read') {
        broadcastControl(snapshotMessage());
        return;
      }
      storedBoardsRead = { state: 'unread' };
    });
    storedBoardsRead = { state: 'rereading', done };
  }

  async function saveNewRecord(record: BoardRecord, verb: string, note: string): Promise<WhiteboardReply> {
    if (storedBoardsRead.state !== 'read') {
      rereadStoredBoards();
      return refusal(503, `the stored boards are not read yet, so the board was not ${verb}; try again in a few seconds`);
    }
    const boardId = record.board.id;
    recordsByBoardId.set(boardId, record);
    try {
      await writeQueue.run(boardId, () => store.save(null, record));
    } catch (error) {
      recordsByBoardId.delete(boardId);
      logger.warn(`[whiteboard] board ${boardId} could not be ${verb}: ${errorMessage(error)}`);
      return refusal(500, `the board could not be saved, so it was not ${verb}`);
    }
    broadcastSummariesIfChanged(null, record);
    return { status: 200, body: { ok: true, board: summaryOf(record, now()), note } };
  }

  function putOps(boardId: string, ops: readonly OperatorOp[], author: Author, refusalOf: PutRefusalCheck = noPutRefusal): Promise<WhiteboardReply> {
    if (Buffer.byteLength(JSON.stringify(ops)) > WHITEBOARD_LIMITS.putBytes) {
      return Promise.resolve(refusal(413, `one put carries at most ${WHITEBOARD_LIMITS.putBytes} bytes of ops, so nothing changed`));
    }
    return applyPut(boardId, () => ops, author, { refusalOf });
  }

  function applyPut(boardId: string, opsOf: (board: Board) => readonly OperatorOp[], author: Author, { confirmsRefs = true, isAuthoring, refusalOf = noPutRefusal }: { confirmsRefs?: boolean; isAuthoring?: boolean; refusalOf?: PutRefusalCheck } = {}): Promise<WhiteboardReply> {
    return changeRecord(boardId, async (record) => {
      const ops = opsOf(record.board);
      const linkProblem = ops.flatMap((op) => (op.op === 'board' && typeof op.link === 'string' ? [linkPathProblem(op.link)] : [])).find((problemText) => problemText !== null);
      if (linkProblem) return { ok: false, reply: refusal(400, `${linkProblem}, so nothing changed`) };
      if (ops.length === 0) return { ok: true, record, reply: { status: 200, body: { ok: true, version: record.board.version } } };
      const linkOf = (boxId: string) => mediaOfBoxIn(record.board, boxId)?.link ?? null;
      const applied = await applyOpsToRecord(record, ops.map((op) => (op.op === 'restore' ? op : withServerSyncedHash(op, linkOf))), author, { confirmsRefs, ...(isAuthoring === undefined ? {} : { isAuthoring }) });
      if (!applied.ok) return { ok: false, reply: refusal(400, `${applied.error}, so nothing changed`) };
      const putRefusal = refusalOf(record, applied.staged.afterById);
      if (putRefusal) return { ok: false, reply: refusal(409, `${putRefusal}, so nothing changed`) };
      const boardSharingFolder = boardSharingLinkedFolderOf(record.board, applied.record.board);
      if (boardSharingFolder) return { ok: false, reply: refusal(409, `the board ${boardSharingFolder.title} already links ${applied.record.board.link}, and two boards on one folder would write over each other, so nothing changed`) };
      const replyAfterCommit = (saved: BoardRecord, layout: LayoutSummary | null): CommittedReply => {
        const warnings = layout?.warnings ?? [UNREADABLE_LAYOUT_WARNING];
        const body = { ok: true as const, version: saved.board.version, ...(warnings.length > 0 ? { warnings } : {}) };
        return { reply: { status: 200, body, ...(applied.staged.restoreWarnings.length > 0 ? { restoreWarnings: applied.staged.restoreWarnings } : {}) } };
      };
      return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, version: applied.record.board.version } }, patch: applied.patch, staged: applied.staged, replyAfterCommit };
    });
  }

  function stagedRefusalOf(boardBefore: Board, afterById: ReadonlyMap<string, Element | null>): string | null {
    for (const element of afterById.values()) {
      const before = element ? boardBefore.elements.get(element.id) : undefined;
      if (element?.kind !== 'box') continue;
      const media = element.media;
      if (!media) continue;
      const mediaBefore = before?.kind === 'box' ? before.media : null;
      if (JSON.stringify(mediaBefore) === JSON.stringify(media)) continue;
      const linkRefusal = linkRefusalOf(element.id, media, mediaBefore);
      if (linkRefusal) return linkRefusal;
      const mismatch = assets.mismatchOf(media);
      if (mismatch) return `box ${element.id} names ${mismatch}`;
    }
    return null;
  }

  function linkRefusalOf(boxId: string, media: BoxMedia, mediaBefore: BoxMedia | null): string | null {
    if (media.link === null) return null;
    if (!isLinkableMediaKind(media.kind)) return `box ${boxId} links its ${media.kind} to a file, but only a Markdown or Fountain doc, a CSV, TSV or XLSX sheet or an HTML page can be linked`;
    if (media.link.path === mediaBefore?.link?.path) return null;
    const pathProblem = linkPathProblem(media.link.path);
    return pathProblem ? `box ${boxId}: ${pathProblem}` : null;
  }

  function linkRootOf(board: Board): string | null {
    return board.codeSessionId ? codeContextOf(board.codeSessionId)?.root ?? null : null;
  }

  function linkRootsOf(board: Board): LinkRootOf {
    const boardRoot = linkRootOf(board);
    return (link) => (link.sessionId === null ? boardRoot : codeContextOf(link.sessionId)?.root ?? null);
  }

  function linkedFolderKeyOf(board: Board): string | null {
    const root = linkRootOf(board);
    return root === null || board.link === null ? null : path.resolve(root, board.link).toLowerCase();
  }

  function boardSharingLinkedFolderOf(boardBefore: Board, boardAfter: Board): Board | null {
    const isLinkMoved = boardAfter.link !== boardBefore.link || boardAfter.codeSessionId !== boardBefore.codeSessionId;
    const folderKey = linkedFolderKeyOf(boardAfter);
    if (!isLinkMoved || folderKey === null) return null;
    const sharingRecord = [...recordsByBoardId.values()].find((other) => other.board.id !== boardAfter.id && linkedFolderKeyOf(other.board) === folderKey);
    return sharingRecord?.board ?? null;
  }

  function boardKeepingLinkedFolderOf(board: Board): Board | null {
    const folderKey = linkedFolderKeyOf(board);
    if (folderKey === null) return null;
    const keeperId = linkedFolderKeeperIdByKey.get(folderKey);
    const keeper = keeperId === undefined || keeperId === board.id ? undefined : recordsByBoardId.get(keeperId)?.board;
    if (keeper && linkedFolderKeyOf(keeper) === folderKey) return keeper;
    linkedFolderKeeperIdByKey.set(folderKey, board.id);
    return null;
  }

  function mediaJsonOf(board: Board, boxId: string): string {
    return JSON.stringify(mediaOfBoxIn(board, boxId));
  }

  async function syncLinks(boardId: string): Promise<LinkStateOfBox[]> {
    await syncLinkedFolder(boardId);
    const loading = await loadedRecordOf(boardId);
    if (!loading.ok) return [];
    await followLinkedCards(loading.record.board);
    return syncLinkedCards(boardId, boardIndexOf(loading.record.board.elements).linkedBoxIds);
  }

  async function syncLinkedCards(boardId: string, boxIds: Iterable<string>): Promise<LinkStateOfBox[]> {
    if (linkFollowingStop.signal.aborted) return [];
    const loading = await loadedRecordOf(boardId);
    if (!loading.ok) return [];
    const syncedBoard = loading.record.board;
    const linkedBoxIdsOnBoard = boardIndexOf(syncedBoard.elements).linkedBoxIds;
    const linkedBoxIds = [...boxIds].filter((boxId) => linkedBoxIdsOnBoard.has(boxId));
    if (linkedBoxIds.length === 0) return [];
    const mediaJsonReadByBoxId = new Map(linkedBoxIds.map((boxId) => [boxId, mediaJsonOf(syncedBoard, boxId)]));
    const synced = await syncLinkedBoxes(syncedBoard, linkedBoxIds, linkRootsOf(syncedBoard), assets);
    if (synced.ops.length === 0) return synced.linkStates;
    const reply = await changeRecord(boardId, async (record) => {
      const freshOps = synced.ops.filter((op) => op.op === 'set' && mediaJsonOf(record.board, op.id) === mediaJsonReadByBoxId.get(op.id));
      if (freshOps.length === 0) return { ok: false, reply: refusal(409, 'the linked cards changed while their files were read') };
      const applied = await applyOpsToRecord(record, freshOps, GLIMMERVOID_AUTHOR, { sessionActedForOf: (elementId) => linkSessionOf(record.board, elementId) });
      if (!applied.ok) return { ok: false, reply: refusal(400, applied.error) };
      return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, version: applied.record.board.version } }, patch: applied.patch, staged: applied.staged };
    });
    if (!reply.body.ok && reply.status !== 409) logger.warn(`[whiteboard] linked cards on board ${boardId} could not follow their files: ${reply.body.error}`);
    return synced.linkStates;
  }

  async function saveLinkedDocOf(boardId: string, boxId: string, text: string, baseAsset: string): Promise<OperatorReply> {
    await loaded;
    const found = findBoardId(boardId, null);
    if (!found.ok) return operatorReplyOf(found.reply);
    let isConflict = false;
    let savedMedia: BoxMedia | null = null;
    const reply = await changeRecord(found.boardId, async (record) => {
      const saved = await saveLinkedDoc(record.board, boxId, linkRootsOf(record.board), text, baseAsset, assets);
      if (!saved.ok) {
        isConflict = saved.isConflict;
        return { ok: false, reply: refusal(isConflict ? 409 : 400, saved.error) };
      }
      const applied = await applyOpsToRecord(record, [saved.op], OPERATOR_AUTHOR);
      if (!applied.ok) return { ok: false, reply: refusal(400, `the file was saved, but the card could not take it: ${applied.error}`) };
      savedMedia = saved.media;
      return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, version: applied.record.board.version } }, patch: applied.patch, staged: applied.staged };
    });
    const operatorReply = operatorReplyOf(reply);
    if (isConflict) await syncLinks(found.boardId);
    if (!operatorReply.ok) return { ...operatorReply, isConflict };
    return savedMedia ? { ...operatorReply, savedMedia } : operatorReply;
  }

  function mediaOfBoxIn(board: Board, boxId: string): BoxMedia | null {
    const element = board.elements.get(boxId);
    return element?.kind === 'box' ? element.media : null;
  }

  async function linkedReviewFor(boardId: string, board: Board, options: { readsChanges: boolean; elementIds?: ReadonlySet<string> | null }, linkStates: LinkStateOfBox[]): Promise<BoardReview> {
    const review = await reviewFor(recordsByBoardId.get(boardId)?.board ?? board, options);
    return { ...review, linkStates };
  }

  function holdReleasedAssets(board: Board, releasedAssetIds: ReadonlySet<string>): void {
    const assetRefCount = boardIndexOf(board.elements).assetRefCount;
    for (const releasedAssetId of releasedAssetIds) {
      if (!assetRefCount.has(releasedAssetId)) assets.hold(releasedAssetId, RELEASE_HOLD_MS);
    }
  }

  async function basePinPositionsFor(board: Board, ops: readonly OperatorOp[]): Promise<{ ok: true; pins: PinPositions | null } | { ok: false; error: string }> {
    const nearTargetIds = unplacedNearTargetIdsOf(board, ops);
    if (nearTargetIds.length === 0) return { ok: true, pins: null };
    try {
      return { ok: true, pins: await tiles.pinPositionsOf(board, nearTargetIds) };
    } catch (error: unknown) {
      logger.warn(`[whiteboard] board ${board.id} could not be laid out to place boxes near ${nearTargetIds.join(', ')}: ${errorMessage(error)}`);
      return { ok: false, error: `the whiteboard layout could not place boxes near ${nearTargetIds.join(', ')} right now, so send the put again` };
    }
  }

  async function applyOpsToRecord(record: BoardRecord, unstampedOps: readonly OperatorOp[], author: Author, { confirmsRefs = false, isAuthoring = author.id !== GLIMMERVOID_AUTHOR.id, sessionActedForOf = noSessionActedFor }: { confirmsRefs?: boolean; isAuthoring?: boolean; sessionActedForOf?: SessionActedForOf } = {}): Promise<AppliedOps> {
    const ops = await withRefHashesStamped(record.board, unstampedOps, confirmsRefs);
    const pinned = await basePinPositionsFor(record.board, ops);
    if (!pinned.ok) return pinned;
    const basePinPositions = pinned.pins;
    const result = stageOps(record.board, ops, author, now(), basePinPositions);
    if (!result.ok) return result;
    const refusalText = stagedRefusalOf(record.board, result.afterById);
    if (refusalText) return { ok: false, error: refusalText };
    const releasedAssetIds = new Set([...result.afterById.keys()].flatMap((id) => assetIdOf(record.board.elements.get(id)) ?? []));
    const next = recordPut(record, { ...result, changes: result.changes.map((change) => changeActedFor(change, sessionActedForOf(change.elementId))) });
    const patch: WhiteboardPatch = {
      boardId: record.board.id, fromVersion: record.board.version, toVersion: next.board.version,
      author: { id: author.id, name: author.name }, updatedAt: next.board.updatedAt, diff: result.diff, before: result.before, places: result.places,
    };
    const commit = (): void => {
      result.commit();
      holdReleasedAssets(record.board, releasedAssetIds);
    };
    return { ok: true, record: next, patch, staged: { diff: result.diff, afterById: result.afterById, reslottedFollowers: result.reslottedFollowers, restoreWarnings: result.warnings, writtenBy: isAuthoring ? author.id : null, writerOf: (elementId) => writerByElementIdByBoardId.get(record.board.id)?.get(elementId) ?? null, commit } };
  }

  async function refRootOf(board: Board): Promise<string | null> {
    const codeContext = board.codeSessionId ? codeContextOf(board.codeSessionId) : null;
    if (codeContext) return codeContext.root;
    if (board.project === null || !(await isProjectFolderPresent(board.project))) return null;
    return board.project;
  }

  async function reviewFor(board: Board, { readsChanges, elementIds = null }: { readsChanges: boolean; elementIds?: ReadonlySet<string> | null }): Promise<BoardReview> {
    const codeContext = board.codeSessionId ? codeContextOf(board.codeSessionId) : null;
    const refRoot = await refRootOf(board);
    if (refRoot === null) return reviewBoard(board, null, elementIds);
    const anchorFileFacts = await readAnchorFileFacts(refRoot, referencedRefs(board, elementIds));
    if (!codeContext) return reviewBoard(board, { ...anchorFileFacts, changes: null }, elementIds);
    const changes = readsChanges ? await readChangeFacts(codeContext.buildChangeMap) : null;
    return reviewBoard(board, { ...anchorFileFacts, changes }, elementIds);
  }

  async function withRefHashesStamped(board: Board, ops: readonly OperatorOp[], confirmsRefs: boolean): Promise<OperatorOp[]> {
    const addedBoxIds = new Set<string>();
    const stampedRefsByOpIndex = new Map<number, string[]>();
    ops.forEach((op, opIndex) => {
      if (op.op === 'add' && op.element.kind === 'box') {
        addedBoxIds.add(op.element.id);
        stampedRefsByOpIndex.set(opIndex, op.element.refs);
      }
      const isBoxSet = op.op === 'set' && (board.elements.get(op.id)?.kind === 'box' || addedBoxIds.has(op.id));
      if (isBoxSet && confirmsRefs && Array.isArray(op.fields.refs)) stampedRefsByOpIndex.set(opIndex, op.fields.refs.filter((ref) => typeof ref === 'string'));
    });
    const stampedRefs = [...new Set([...stampedRefsByOpIndex.values()].flat())];
    const refRoot = stampedRefs.length > 0 ? await refRootOf(board) : null;
    const hashByRef = refRoot === null ? new Map<string, string | null>() : (await readAnchorFileFacts(refRoot, stampedRefs)).hashByRef;
    const hashesOf = (refs: readonly string[]): Record<string, string> => Object.fromEntries(refs.flatMap((ref) => {
      const hash = hashByRef.get(ref);
      return hash ? [[ref, hash]] : [];
    }));
    return ops.map((op, opIndex): OperatorOp => {
      const stampedRefsOfOp = stampedRefsByOpIndex.get(opIndex);
      if (op.op === 'add' && op.element.kind === 'box') return { ...op, element: { ...op.element, refHashes: hashesOf(stampedRefsOfOp ?? []) } };
      if (op.op !== 'set') return op;
      const { refHashes: _ignoredRefHashes, ...fields } = op.fields;
      return stampedRefsOfOp ? { ...op, fields: { ...fields, refHashes: hashesOf(stampedRefsOfOp) } } : { ...op, fields };
    });
  }

  async function readDocOf(boardId: string, boxId: string): Promise<WhiteboardReply> {
    await syncLinks(boardId);
    const loading = await loadedRecordOf(boardId);
    if (!loading.ok) return loading.reply;
    const { board } = loading.record;
    const element = board.elements.get(boxId);
    const media = element?.kind === 'box' ? element.media : null;
    if (media?.kind !== 'doc' && media?.kind !== 'sheet') {
      return refusal(400, `${boxId} on board "${board.title}" holds no document or sheet; whiteboard doc reads a box whose media kind is doc or sheet`);
    }
    const text = await assets.readDocText(media);
    if (text === null) return refusal(404, `the document ${boxId} on board "${board.title}" shows is not stored any more`);
    return { status: 200, body: { ok: true, box: boxId, text } };
  }

  function boardLinkSentenceOf(boardId: string, boxIds: readonly string[]): string {
    if (dashboardOrigin === null) return '';
    const boardTitle = (recordsByBoardId.get(boardId)?.board.title ?? 'Board').replace(/[[\]\\]/g, '\\$&');
    return `end your message to the operator about this board with the Markdown link [${boardTitle}](${boardLinkUrl(dashboardOrigin(), boardId, boxIds)}) so they can jump to it`;
  }

  function withBoardLink(reply: WhiteboardReply, boardId: string, boxIds: readonly string[] = []): WhiteboardReply {
    const linkSentence = boardLinkSentenceOf(boardId, boxIds);
    const { body } = reply;
    if (!linkSentence || !body.ok) return reply;
    const isBoardReply = 'board' in body || ('version' in body && !('elements' in body));
    if (!isBoardReply) return reply;
    return { ...reply, body: { ...body, boardLinkNote: linkSentence } };
  }

  function withLinkToItsBoard(reply: WhiteboardReply): WhiteboardReply {
    if (!reply.body.ok || !('board' in reply.body)) return reply;
    return withBoardLink(reply, reply.body.board.id);
  }

  async function reviewedPut(boardId: string, ops: readonly Op[], author: Author, { isAgentWritten }: { isAgentWritten: boolean }): Promise<WhiteboardReply> {
    const agentRefusalOf: PutRefusalCheck = (recordBefore, afterById) => unreadChangeRefusalOf(recordBefore, author.id, afterById) ?? agentPutRefusalOf(recordBefore.board, afterById, isFamilyOf(author.id));
    const reply = await putOps(boardId, ops, author, isAgentWritten ? agentRefusalOf : noPutRefusal);
    const board = recordsByBoardId.get(boardId)?.board;
    if (!reply.body.ok || !('version' in reply.body) || 'elements' in reply.body || !board) return reply;
    const habitWarnings = habitWarningsOf(board, ops);
    const isCodeSessionChanged = ops.some((op) => op.op === 'board' && op.codeSessionId !== undefined);
    const elementIds = isCodeSessionChanged ? null : new Set(ops.flatMap(elementIdsNamedBy));
    const { anchorWarnings, stepWarnings } = await reviewFor(board, { readsChanges: stepBoxesOf(board).length > 0, elementIds });
    if (anchorWarnings.length === 0 && stepWarnings.length === 0 && habitWarnings.length === 0) return reply;
    return { status: reply.status, body: { ...reply.body, warnings: cappedWarnings([...reply.body.warnings ?? [], ...anchorWarnings, ...stepWarnings, ...habitWarnings]) } };
  }

  function focusFor(boardId: string, readerId: string, requested: BoardRegion | undefined): BoardRegion | null {
    const operatorView = tiles.operatorViewOf(boardId)?.view ?? null;
    const focusByBoardId = agentFocusBySessionId.get(readerId) ?? new Map<string, AgentFocus>();
    agentFocusBySessionId.set(readerId, focusByBoardId);
    if (requested) {
      focusByBoardId.set(boardId, { region: requested, operatorView });
      return requested;
    }
    const kept = focusByBoardId.get(boardId);
    if (kept && kept.operatorView === operatorView) return kept.region;
    focusByBoardId.delete(boardId);
    return operatorView;
  }

  async function readBoard(boardId: string, readerId: string, request: Extract<WhiteboardAgentRequest, { sub: 'get' }>): Promise<WhiteboardReply> {
    const linkStates = await syncLinks(boardId);
    const reply = await changeRecord(boardId, async (record) => {
      const changes = changesForReader(record, readerId);
      const next = request.peek === true || record.cursorBySessionId[readerId] === record.board.version ? record : markRead(record, readerId);
      if (isWholeBoardRead(record.board, request)) return { ok: true, record: next, reply: { status: 200, body: { ok: true, board: boardSnapshotOf(record.board), changes } } };
      const pageStart = pageStartOf(record.board, request.cursor);
      if (!pageStart.ok) return { ok: false, reply: pageStart.reply };
      const pagedFocus = request.cursor === undefined || request.region ? null : pagedFocusBySessionId.get(readerId)?.get(boardId) ?? null;
      if (request.cursor !== undefined && !request.region && !pagedFocus) return { ok: false, reply: refusal(409, 'that cursor is not from a read of this board by this session; read again without cursor') };
      const region = await tiles.regionOf(record.board, pagedFocus ?? focusFor(boardId, readerId, request.region), true).catch((error: unknown) => {
        logger.warn(`[whiteboard] board ${boardId} could not be laid out for a read: ${errorMessage(error)}`);
        return null;
      });
      if (!region?.outline) return { ok: false, reply: refusal(503, 'the board layout could not be read; try again') };
      const { focus, outline } = region;
      const pagedFocusByBoardId = pagedFocusBySessionId.get(readerId) ?? new Map<string, BoardRegion>();
      pagedFocusByBoardId.set(boardId, focus);
      pagedFocusBySessionId.set(readerId, pagedFocusByBoardId);
      const page = pageReplyOf(record.board, region.elementIds, pageStart.offset);
      return { ok: true, record: next, reply: { status: 200, body: { ok: true, board: summaryOf(next, now()), outline, focus, ...page, changes } } };
    });
    if (request.review !== true || !reply.body.ok || !('changes' in reply.body)) return reply;
    const board = recordsByBoardId.get(boardId)?.board;
    if (!board) return reply;
    return { status: reply.status, body: { ...reply.body, review: await linkedReviewFor(boardId, board, { readsChanges: true }, linkStates) } };
  }

  async function queryBoard(boardId: string, query: Extract<WhiteboardAgentRequest, { sub: 'query' }>): Promise<WhiteboardReply> {
    const loading = await loadedRecordOf(boardId);
    if (!loading.ok) return loading.reply;
    const { board } = loading.record;
    const pageStart = pageStartOf(board, query.cursor);
    if (!pageStart.ok) return pageStart.reply;
    const { offset } = pageStart;
    if (query.ids) {
      const missingIds = query.ids.filter((elementId) => !board.elements.get(elementId));
      return { status: 200, body: { ok: true, version: board.version, ...pageReplyOf(board, query.ids, offset), missingIds } };
    }
    if (query.region) {
      const region = await tiles.regionOf(board, query.region, false).catch((error: unknown) => {
        logger.warn(`[whiteboard] board ${boardId} could not be laid out for a query: ${errorMessage(error)}`);
        return null;
      });
      if (!region) return refusal(503, 'the board layout could not be read, so the query found nothing; try again');
      return { status: 200, body: { ok: true, version: board.version, ...pageReplyOf(board, region.elementIds, offset), missingIds: [] } };
    }
    const matchedIds = await store.searchText(boardId, query.text ?? '', offset + WHITEBOARD_LIMITS.readPage + 1).catch((error: unknown) => {
      logger.warn(`[whiteboard] text query on board ${boardId} failed: ${errorMessage(error)}`);
      return null;
    });
    if (!matchedIds) return refusal(503, 'the board text index could not be read, so the query found nothing; try again');
    return { status: 200, body: { ok: true, version: board.version, ...pageReplyOf(board, matchedIds, offset), missingIds: [] } };
  }

  function connectionReply(record: BoardRecord, note: string): WhiteboardReply {
    return { status: 200, body: { ok: true, board: summaryOf(record, now()), note } };
  }

  function filedUnder(record: BoardRecord, project: string | null): BoardRecord {
    if (record.board.project !== null || project === null || isCodeMapBoardTitle(record.board.title)) return record;
    return { ...record, board: { ...record.board, project } };
  }

  function hasCardLinkedToCodeSession(board: Board): boolean {
    return [...board.elements.values()].some((element) => element.kind === 'box' && element.media?.link?.sessionId === null);
  }

  function connectBoard(boardId: string, sessionId: string, project: string | null, { isAutoJoin = false, alsoConnectedSessionIds = [] }: { isAutoJoin?: boolean; alsoConnectedSessionIds?: readonly string[] } = {}): Promise<WhiteboardReply> {
    return changeRecord(boardId, async (record) => {
      const connectedWith = (current: BoardRecord) => filedUnder([...alsoConnectedSessionIds, sessionId].reduce(connectSession, current), project);
      const isCodeSessionGone = record.board.codeSessionId === null || codeContextOf(record.board.codeSessionId) === null;
      const isOfBoardProject = record.board.project === null || isSameProject(record.board.project, project);
      const mayClaim = !isAutoJoin || !hasCardLinkedToCodeSession(record.board);
      const claimed = isCodeSessionGone && isOfBoardProject && mayClaim ? await applyOpsToRecord(record, [{ op: 'board', codeSessionId: sessionId }], GLIMMERVOID_AUTHOR, { sessionActedForOf: () => sessionId }) : null;
      if (!claimed?.ok) {
        const next = connectedWith(record);
        return { ok: true, record: next, reply: connectionReply(next, PUT_GUIDE) };
      }
      const next = connectedWith(claimed.record);
      return { ok: true, record: next, reply: connectionReply(next, PUT_GUIDE), patch: claimed.patch, staged: claimed.staged };
    });
  }

  async function adoptIfUnfiled(boardId: string, project: string): Promise<void> {
    const existing = recordsByBoardId.get(boardId);
    if (!existing || existing.board.project !== null || isCodeMapBoardTitle(existing.board.title)) return;
    if (projectBoardIdsInJoinOrder(recordsByBoardId.values(), project, now()).some((id) => id !== boardId)) return;
    await changeRecord(boardId, (record) => {
      const next = filedUnder(record, project);
      return { ok: true, record: next, reply: connectionReply(next, `filed under ${next.board.project}`) };
    });
  }

  function takeAttachmentTicket(sessionId: string): number {
    attachmentTicketCount += 1;
    latestAttachmentTicketBySessionId.set(sessionId, attachmentTicketCount);
    return attachmentTicketCount;
  }

  function sharedMarkPathOf(boardId: string): string {
    return path.join(boardsRoot, `${boardId}.shared`);
  }

  function sharedStateOf(boardId: string): Promise<'shared' | 'unshared' | 'unreadable'> {
    return fsp.access(sharedMarkPathOf(boardId)).then(() => 'shared', (error: unknown) => (Reflect.get(Object(error), 'code') === 'ENOENT' ? 'unshared' : 'unreadable'));
  }

  function markShared(boardId: string): Promise<boolean> {
    return fsp.writeFile(sharedMarkPathOf(boardId), '').then(() => true, () => false);
  }

  async function unmarkShared(boardId: string): Promise<void> {
    await fsp.rm(sharedMarkPathOf(boardId), { force: true }).catch((error: unknown) => logger.warn(`[whiteboard] the shared mark of board ${boardId} could not be removed: ${errorMessage(error)}`));
  }

  function projectKeyOf(project: string): string {
    return caseFoldedPathKey(path.resolve(project));
  }

  function persistSessionAreas(): Promise<boolean> {
    return sessionAreaWriteQueue.run(() => {
      const areas = {
        areaLeftByRootSessionIdByBoardId: Object.fromEntries([...areaLeftByRootSessionIdByBoardId].map(([boardId, areaLefts]) => [boardId, Object.fromEntries(areaLefts)])),
        rootIdBySessionId: Object.fromEntries(rootIdBySessionId),
      };
      return sessionAreaStore.write(areas, () => `${JSON.stringify(areas, null, 2)}\n`);
    });
  }

  function persistAttachments(): Promise<boolean> {
    return attachmentWriteQueue.run(() => {
      const attachments = Object.fromEntries(attachedBoardIdBySessionId);
      return attachmentStore.write(attachments, () => `${JSON.stringify(attachments, null, 2)}\n`);
    });
  }

  function clearAttachment(boardId: string, sessionId: string): Promise<boolean> {
    if (attachedBoardIdBySessionId.get(sessionId) === boardId) {
      attachedBoardIdBySessionId.delete(sessionId);
      announcedAttachedBoardIdBySessionId.delete(sessionId);
    }
    return persistAttachments();
  }

  async function attachBoard(boardId: string, sessionId: string): Promise<WhiteboardReply> {
    await attachmentStore.load();
    const ticket = takeAttachmentTicket(sessionId);
    const reply = await connectBoard(boardId, sessionId, projectOf(sessionId));
    const isStillConnected = sessionId in (recordsByBoardId.get(boardId)?.cursorBySessionId ?? {});
    const isLatestAttachmentAction = latestAttachmentTicketBySessionId.get(sessionId) === ticket;
    if (reply.status !== 200 || !isStillConnected || !isLatestAttachmentAction) return reply;
    attachedBoardIdBySessionId.set(sessionId, boardId);
    announcedAttachedBoardIdBySessionId.delete(sessionId);
    const isSaved = await persistAttachments();
    if (!isSaved) return refusal(500, 'the board is beside this session, but saving that failed, so it is no longer beside it after a restart; try again');
    return reply;
  }

  async function detachBoard(boardId: string, sessionId: string): Promise<WhiteboardReply> {
    await attachmentStore.load();
    takeAttachmentTicket(sessionId);
    const isSaved = await clearAttachment(boardId, sessionId);
    if (!isSaved) return refusal(500, 'the board is no longer beside this session, but saving that failed, so it comes back after a restart; try again');
    const record = recordsByBoardId.get(boardId);
    if (!record) return refusal(404, DELETED_BOARD_TEXT);
    return connectionReply(record, 'the board is no longer beside this session');
  }

  function attachedRecordOf(sessionId: string): BoardRecord | null {
    const attachedBoardId = attachedBoardIdBySessionId.get(sessionId);
    const record = attachedBoardId === undefined ? undefined : recordsByBoardId.get(attachedBoardId);
    if (!record || !(sessionId in record.cursorBySessionId)) return null;
    return record;
  }

  function takeAttachedBoardLine(sessionId: string): string | null {
    const attached = attachedRecordOf(sessionId);
    if (!attached || announcedAttachedBoardIdBySessionId.get(sessionId) === attached.board.id) return null;
    announcedAttachedBoardIdBySessionId.set(sessionId, attached.board.id);
    return attachedBoardNoticeLineFor(attached.board);
  }

  async function disconnectBoard(boardId: string, sessionId: string): Promise<WhiteboardReply> {
    await attachmentStore.load();
    takeAttachmentTicket(sessionId);
    const reply = await changeRecord(boardId, async (record) => {
      const next = disconnectSession(record, sessionId);
      return { ok: true, record: next, reply: connectionReply(next, 'this session is no longer told when this board changes') };
    });
    if (reply.status !== 200) return reply;
    const isSaved = await clearAttachment(boardId, sessionId);
    if (!isSaved) return refusal(500, 'this session is no longer told when this board changes, but saving that failed, so the board comes back beside it after a restart; try again');
    return reply;
  }

  function removeBoard(boardId: string): Promise<WhiteboardReply> {
    return writeQueue.run(boardId, async () => {
      const current = recordsByBoardId.get(boardId);
      if (!current) return refusal(404, DELETED_BOARD_TEXT);
      return deleteRecordInSlot(current);
    });
  }

  async function deleteRecordInSlot(current: BoardRecord): Promise<WhiteboardReply> {
    const boardId = current.board.id;
    const isLinkedFolderKeeper = boardKeepingLinkedFolderOf(current.board) === null;
    try {
      await fsp.rm(path.join(boardsRoot, `${boardId}${BOARD_FILE_EXTENSION}`), { force: true });
      await store.remove(boardId);
    } catch (error) {
      logger.warn(`[whiteboard] board ${boardId} could not be deleted: ${errorMessage(error)}`);
      return refusal(500, 'the board could not be deleted, so it is still here');
    }
    recordsByBoardId.delete(boardId);
    unloadedBoardIds.delete(boardId);
    areaLeftByRootSessionIdByBoardId.delete(boardId);
    await unmarkShared(boardId);
    deletedBoardIds.add(boardId);
    forgetBoardWriters(boardId);
    if (isLinkedFolderKeeper) await linkedBoards.removeFolder(current.board, linkRootOf(current.board)).catch((error: unknown) => logger.warn(`[whiteboard] the linked folder of board ${boardId} could not be removed: ${errorMessage(error)}`));
    forgetLink(boardId);
    stopFollowingLinkedCardsOf(boardId);
    tiles.forgetBoard(boardId);
    void forgetBoardRenders(path.join(boardsRoot, RENDERS_FOLDER_NAME), boardId);
    void forgetBoardFileExport(path.join(boardsRoot, EXPORTS_FOLDER_NAME), boardId);
    broadcastControl({ type: 'whiteboard-removed', boardId });
    broadcastSummariesIfChanged(current, null);
    void sweepUnusedAssets();
    return { status: 200, body: { ok: true, version: current.board.version } };
  }

  async function deleteProjectBoard(boardId: string, caller: WhiteboardCaller): Promise<WhiteboardReply> {
    const callerProject = caller.project;
    if (!isSameProject(recordsByBoardId.get(boardId)?.board.project ?? null, callerProject)) {
      return refusal(403, 'a session deletes only a board of its own project, so this board is still here; the operator can delete it from the dashboard');
    }
    const shared = await sharedStateOf(boardId);
    if (shared === 'unreadable') return refusal(503, 'whether other sessions share this board could not be read, so it is still here; try again');
    if (shared === 'shared') return refusal(409, 'sessions of this project share this board, so it is still here; remove the boxes of this session instead, and the operator can delete the board from the dashboard');
    return removeBoard(boardId);
  }

  async function operatorBoardCommand(boardId: string, command: (foundBoardId: string) => Promise<WhiteboardReply>): Promise<OperatorReply> {
    await loaded;
    const found = findBoardId(boardId, null);
    if (!found.ok) return operatorReplyOf(found.reply);
    return operatorReplyOf(await command(found.boardId));
  }

  const handleOperator: WhiteboardPort['handleOperator'] = {
    create: async (title, project = null) => {
      await loaded;
      const reply = project ? await projectJoinQueue.run(projectKeyOf(project), () => createBoardFor(null, title, [], project)) : await createBoardFor(null, title);
      return operatorReplyOf(reply);
    },
    put: (boardId, ops, expected) => operatorBoardCommand(boardId, (foundBoardId) => putOps(foundBoardId, ops, OPERATOR_AUTHOR, expected ? (recordBefore, afterById) => changedSinceRefusalOf(recordBefore, expected, afterById) : noPutRefusal)),
    remove: (boardId) => operatorBoardCommand(boardId, removeBoard),
    get: (boardId) => operatorBoardCommand(boardId, async (foundBoardId) => {
      await syncLinks(foundBoardId);
      const loading = await loadedRecordOf(foundBoardId);
      if (!loading.ok) return loading.reply;
      return { status: 200, body: { ok: true, board: boardSnapshotOf(loading.record.board), changes: [] } };
    }),
    review: async (boardId) => {
      await loaded;
      const loading = await loadedRecordOf(boardId);
      if (!loading.ok) return operatorReplyOf(loading.reply);
      const linkStates = await syncLinks(boardId);
      return { ok: true, error: null, review: await linkedReviewFor(boardId, loading.record.board, { readsChanges: true }, linkStates) };
    },
    slides: async (boardId) => {
      await loaded;
      const loading = await loadedRecordOf(boardId);
      if (!loading.ok) return operatorReplyOf(loading.reply);
      return slideChainReplyOf(loading.record.board);
    },
    locate: async (boardId, boxIds) => {
      await loaded;
      const rectByBoxId = await boxRectsOf(boardId, boxIds).catch((error: unknown) => {
        logger.warn(`[whiteboard] board ${boardId} could not locate the boxes a board link names: ${errorMessage(error)}`);
        return null;
      });
      if (!rectByBoxId) return { ok: false, error: 'Glimmervoid could not lay out the board to find those cards.' };
      return { ok: true, error: null, located: Object.entries(rectByBoxId).map(([id, rect]) => ({ id, rect })) };
    },
    connect: (boardId, sessionId) => operatorBoardCommand(boardId, (foundBoardId) => attachBoard(foundBoardId, sessionId)),
    disconnect: (boardId, sessionId) => operatorBoardCommand(boardId, (foundBoardId) => disconnectBoard(foundBoardId, sessionId)),
    saveLinkedDoc: saveLinkedDocOf,
    exportFile: async (boardId) => {
      await loaded;
      const found = findBoardId(boardId, null);
      if (!found.ok) return { ok: false, status: found.reply.status, error: found.reply.body.ok ? 'no such board' : found.reply.body.error };
      return exportedBoardFile(found.boardId);
    },
    importFile: (gzipped) => importBoardFile(gzipped, null),
    detach: (boardId, sessionId) => operatorBoardCommand(boardId, (foundBoardId) => detachBoard(foundBoardId, sessionId)),
  };

  async function changeHead(boardId: string, nextOf: (current: BoardRecord) => BoardRecord): Promise<void> {
    await writeQueue.run(boardId, async () => {
      const current = recordsByBoardId.get(boardId);
      if (!current) return;
      const next = nextOf(current);
      if (next === current) return;
      if (await saveRecordInSlot(current, next, null)) broadcastSummariesIfChanged(current, next);
    });
  }

  function closeConnections(boardId: string, closedSessionIds: readonly string[]): Promise<void> {
    return changeHead(boardId, (current) => closedSessionIds.reduce(disconnectSession, current));
  }

  async function forgetClosedSessions(isClosedSession: (sessionId: string) => boolean): Promise<void> {
    await loaded;
    for (const sessionId of [...announcedVersionByBoardIdBySessionId.keys()].filter(isClosedSession)) announcedVersionByBoardIdBySessionId.delete(sessionId);
    const closedAttachedSessionIds = [...attachedBoardIdBySessionId.keys()].filter(isClosedSession);
    for (const sessionId of closedAttachedSessionIds) attachedBoardIdBySessionId.delete(sessionId);
    if (closedAttachedSessionIds.length > 0) await persistAttachments();
    for (const sessionId of [...latestAttachmentTicketBySessionId.keys()].filter(isClosedSession)) latestAttachmentTicketBySessionId.delete(sessionId);
    for (const sessionId of [...announcedAttachedBoardIdBySessionId.keys()].filter(isClosedSession)) announcedAttachedBoardIdBySessionId.delete(sessionId);
    const closedConnectionsPerBoard = [...recordsByBoardId].map(([boardId, record]) => ({ boardId, closedSessionIds: Object.keys(record.cursorBySessionId).filter(isClosedSession) }));
    await Promise.all(closedConnectionsPerBoard
      .filter(({ closedSessionIds }) => closedSessionIds.length > 0)
      .map(({ boardId, closedSessionIds }) => closeConnections(boardId, closedSessionIds)));
  }

  function knownProjectOf(record: BoardRecord): string | null {
    const sessionIds = [record.createdBy, record.board.codeSessionId, ...Object.keys(record.cursorBySessionId)].filter((sessionId) => sessionId !== null);
    return sessionIds.map(projectOf).find((project) => project !== null) ?? null;
  }

  async function fileUnfiledBoards(): Promise<void> {
    await loaded;
    const unfiledBoardIds = [...recordsByBoardId.values()].filter((record) => record.board.project === null).map((record) => record.board.id);
    await Promise.all(unfiledBoardIds.map((boardId) => changeHead(boardId, (current) => filedUnder(current, knownProjectOf(current)))));
    await archiveExtraProjectBoards();
  }

  function noteElementWriter(boardId: string, elementId: string, writer: string | null): void {
    const writerByElementId = writerByElementIdByBoardId.get(boardId) ?? new Map<string, string>();
    writerByElementIdByBoardId.set(boardId, writerByElementId);
    const previousWriter = writerByElementId.get(elementId);
    if (previousWriter !== undefined) writtenIdsByBoardIdBySessionId.get(previousWriter)?.get(boardId)?.delete(elementId);
    writerByElementId.delete(elementId);
    if (writer === null) return;
    writerByElementId.set(elementId, writer);
    const writtenByBoardId = writtenIdsByBoardIdBySessionId.get(writer) ?? new Map<string, Set<string>>();
    const written = writtenByBoardId.get(boardId) ?? new Set<string>();
    written.add(elementId);
    writtenByBoardId.set(boardId, written);
    writtenIdsByBoardIdBySessionId.set(writer, writtenByBoardId);
  }

  function noteStagedWriters(boardId: string, staged: StagedWrite): void {
    for (const [elementId, change] of Object.entries(staged.diff.elements)) {
      const isRemoved = change[0] === 'remove' || !staged.afterById.get(elementId);
      if (isRemoved) noteElementWriter(boardId, elementId, null);
      if (!isRemoved && staged.writtenBy !== null) noteElementWriter(boardId, elementId, staged.writtenBy);
    }
  }

  function forgetBoardWriters(boardId: string): void {
    for (const elementId of [...writerByElementIdByBoardId.get(boardId)?.keys() ?? []]) noteElementWriter(boardId, elementId, null);
    writerByElementIdByBoardId.delete(boardId);
  }

  async function layoutWarningsWrittenBy(sessionId: string): Promise<string[]> {
    const writtenByBoardId = writtenIdsByBoardIdBySessionId.get(sessionId);
    if (!writtenByBoardId) return [];
    const boardWarnings = await Promise.all([...writtenByBoardId].map(async ([boardId, written]) => {
      const board = await loadedBoardOf(boardId);
      if (!board) return [];
      const warnings = await tiles.warningsNamingOf(board, [...written]);
      return warnings.map((warning) => `board "${board.title}": ${warning}`);
    }));
    return boardWarnings.flat();
  }

  function layoutFreshnessOf(sessionId: string): string {
    const writtenByBoardId = writtenIdsByBoardIdBySessionId.get(sessionId);
    if (!writtenByBoardId) return '';
    return [...writtenByBoardId].map(([boardId, written]) => `${boardId}@${recordsByBoardId.get(boardId)?.board.version ?? 'gone'}:${written.size}`).join(',');
  }

  async function layoutChecksOf(sessionId: string): Promise<CheckOutcome[]> {
    await loaded;
    if (!writtenIdsByBoardIdBySessionId.has(sessionId)) return [];
    const readOnce = () => layoutWarningsWrittenBy(sessionId).then((warnings) => ({ ok: true as const, warnings }), (error: unknown) => ({ ok: false as const, reason: errorMessage(error) }));
    const firstRead = await readOnce();
    const read = firstRead.ok ? firstRead : await readOnce();
    if (!read.ok) return [{ id: BOARD_LAYOUT_CHECK_ID, command: BOARD_LAYOUT_BUILT_IN_COMMAND, status: 'skipped', exitCode: null, outputTail: `the board layout could not be read: ${read.reason}`.slice(-VERIFICATION_OUTPUT_TAIL_BYTES) }];
    const { warnings } = read;
    const outputTail = warnings.length === 0 ? 'no layout warning names an element this session wrote' : `${warnings.join('\n')}\nfix each with whiteboard put, then check again`;
    return [{ id: BOARD_LAYOUT_CHECK_ID, command: BOARD_LAYOUT_BUILT_IN_COMMAND, status: warnings.length === 0 ? 'pass' : 'fail', exitCode: null, outputTail: outputTail.slice(-VERIFICATION_OUTPUT_TAIL_BYTES) }];
  }

  function forgetSession(sessionId: string): Promise<void> {
    writtenIdsByBoardIdBySessionId.delete(sessionId);
    agentFocusBySessionId.delete(sessionId);
    pagedFocusBySessionId.delete(sessionId);
    announcedVersionByBoardIdBySessionId.delete(sessionId);
    return forgetClosedSessions((connectedSessionId) => connectedSessionId === sessionId);
  }

  function isConnected(sessionId: string): boolean {
    return [...recordsByBoardId.values()].some((record) => sessionId in record.cursorBySessionId);
  }

  function takeBoardNotice(sessionId: string, sessionProject: string | null): string | null {
    const announcedBefore = announcedVersionByBoardIdBySessionId.get(sessionId);
    const announcedVersionByBoardId = announcedBefore ?? new Map<string, number>();
    announcedVersionByBoardIdBySessionId.set(sessionId, announcedVersionByBoardId);
    const isFirstPrompt = announcedBefore === undefined;
    const canReachCodeMap = reachesCodeMap(sessionId);
    const projectBoardsLine = isFirstPrompt && sessionProject !== null && canReachCodeMap ? projectBoardsNoticeFor(recordsByBoardId.values(), { sessionId, project: sessionProject }, now()) : null;
    const notice = boardNoticeFor([...recordsByBoardId.values()], sessionId, announcedVersionByBoardId);
    for (const { boardId, version } of notice?.announced ?? []) announcedVersionByBoardId.set(boardId, version);
    const codemapLine = isFirstPrompt && sessionProject !== null && canReachCodeMap ? codemapNoticeOf(sessionProject) : null;
    const lines = [takeAttachedBoardLine(sessionId), projectBoardsLine, codemapLine, notice?.text ?? null].filter((line) => line !== null);
    return lines.length === 0 ? null : lines.join('\n');
  }

  async function attachMedia(caller: WhiteboardCaller, requestedPath: string): Promise<WhiteboardReply> {
    const ingested = await assets.ingestFile(path.resolve(caller.cwd ?? boardsRoot, requestedPath), caller.id);
    if (!ingested.ok) return refusal(ingested.status, ingested.error);
    const note = withUnloadedNote(`put a box with "media":${JSON.stringify({ ...ingested.media, alt: '<what it shows>' })} ${attachedMediaUse(ingested.media)}`, ingested.unloaded);
    return { status: 200, body: { ok: true, media: ingested.media, note } };
  }

  async function pageTitleOf(sourcePath: string): Promise<string | null> {
    const handle = await fsp.open(sourcePath, 'r').catch(() => null);
    if (!handle) return null;
    try {
      const firstChunk = Buffer.alloc(SHOWN_SNIFF_BYTES);
      const { bytesRead } = await handle.read(firstChunk, 0, SHOWN_SNIFF_BYTES, 0);
      return readPageTitle(firstChunk.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  }

  async function showBoardIdFor(caller: WhiteboardCaller, newBoardTitle: string): Promise<{ ok: true; boardId: string; provisionalTitle: string | null } | { ok: false; reply: WhiteboardReply }> {
    const studioLookup = await studioBoardOf(caller.id);
    if (!studioLookup.ok) return studioLookup;
    if (studioLookup.record) {
      const joinRefusal = await joinRefusalForShow(studioLookup.record.board.id, caller.id);
      return joinRefusal ? { ok: false, reply: joinRefusal } : { ok: true, boardId: studioLookup.record.board.id, provisionalTitle: null };
    }
    const sessionBoard = sessionBoardOf(caller.id);
    const isCallerOnSessionBoard = sessionBoard !== null && caller.id in sessionBoard.cursorBySessionId;
    const connected = sessionBoard && !isCallerOnSessionBoard ? await connectBoard(sessionBoard.board.id, caller.id, caller.project, { isAutoJoin: true }) : null;
    if (connected && connected.status !== 200) return { ok: false, reply: connected };
    if (sessionBoard) return { ok: true, boardId: sessionBoard.board.id, provisionalTitle: null };
    const provisionalTitle = newBoardTitle.slice(0, WHITEBOARD_LIMITS.title);
    const { reply, isCreated } = await joinOrCreateBoardFor(caller, provisionalTitle);
    if (!reply.body.ok || !('board' in reply.body)) return { ok: false, reply };
    return { ok: true, boardId: reply.body.board.id, provisionalTitle: isCreated ? provisionalTitle : null };
  }

  async function retitleProvisionalBoard(boardId: string, provisionalTitle: string, title: string, namedForSessionId: string): Promise<boolean> {
    await loaded;
    if (!recordsByBoardId.has(boardId)) return false;
    const reply = await changeRecord(boardId, async (record) => {
      if (record.board.title !== provisionalTitle) return { ok: false, reply: refusal(409, 'the board was renamed since it was created') };
      const applied = await applyOpsToRecord(record, [{ op: 'board', title }], GLIMMERVOID_AUTHOR, { sessionActedForOf: () => namedForSessionId });
      if (!applied.ok) return { ok: false, reply: refusal(400, applied.error) };
      return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, version: applied.record.board.version } }, patch: applied.patch, staged: applied.staged };
    });
    return reply.status === 200;
  }

  async function worktreeRelativePathOf(root: string, sourcePath: string): Promise<string | null> {
    const [realRoot, realSource] = await Promise.all([fsp.realpath(root).catch(() => null), fsp.realpath(sourcePath).catch(() => null)]);
    const linkPath = realRoot && realSource ? path.relative(realRoot, realSource) : '';
    if (!linkPath || linkPath.startsWith('..') || path.isAbsolute(linkPath)) return null;
    return linkPath.split(path.sep).join('/');
  }

  async function linkFor(boardId: string, sourcePath: string, callerId: string): Promise<{ ok: true; link: { path: string; sessionId: string | null } } | { ok: false; reply: WhiteboardReply }> {
    const board = recordsByBoardId.get(boardId)?.board;
    const boardRoot = board ? linkRootOf(board) : null;
    const pathInBoardWorktree = boardRoot === null ? null : await worktreeRelativePathOf(boardRoot, sourcePath);
    if (pathInBoardWorktree !== null) return { ok: true, link: { path: pathInBoardWorktree, sessionId: null } };
    const callerRoot = board?.codeSessionId === callerId ? null : codeContextOf(callerId)?.root ?? null;
    const pathInCallerWorktree = callerRoot === null ? null : await worktreeRelativePathOf(callerRoot, sourcePath);
    if (pathInCallerWorktree !== null) return { ok: true, link: { path: pathInCallerWorktree, sessionId: callerId } };
    if (boardRoot === null && callerRoot === null) return { ok: false, reply: refusal(409, 'show links a file inside the board code session worktree or this session worktree, and neither is running; set one with {"op":"board","codeSessionId":"<session id>"} or show without link') };
    const worktrees = [boardRoot, callerRoot].filter((root) => root !== null).join(' or ');
    return { ok: false, reply: refusal(409, `show links a file inside ${worktrees}, and ${sourcePath} is not in it, so nothing was shown`) };
  }

  async function nearRefusalFor(caller: WhiteboardCaller, near: Near | null): Promise<WhiteboardReply | null> {
    if (near === null) return null;
    const studioLookup = await studioBoardOf(caller.id);
    if (!studioLookup.ok) return studioLookup.reply;
    const sessionBoard = studioLookup.record ?? sessionBoardOf(caller.id);
    if (!sessionBoard) return refusal(409, `show places a card near ${near.of} only on a board this session is connected to, and it has none yet, so nothing was shown; show without near first, or connect to the board that holds ${near.of}`);
    if (sessionBoard.board.elements.get(near.of)?.kind === 'box') return null;
    return refusal(400, `${near.of} is not a box on board "${sessionBoard.board.title}", so nothing was shown`);
  }

  async function showOnBoard(caller: WhiteboardCaller, requestedPath: string, caption: string | null, isLinked: boolean, near: Near | null): Promise<WhiteboardReply> {
    const nearRefusal = await nearRefusalFor(caller, near);
    if (nearRefusal) return nearRefusal;
    const sourcePath = path.resolve(caller.cwd ?? boardsRoot, requestedPath);
    const ingested = await assets.ingestFile(sourcePath, caller.id);
    if (!ingested.ok) return refusal(ingested.status, ingested.error);
    if (isLinked && !isLinkableMediaKind(ingested.media.kind)) return refusal(400, `show links only a Markdown or Fountain doc, a CSV, TSV or XLSX sheet or an HTML page, and ${requestedPath} is a ${ingested.media.kind}, so nothing was shown`);
    const pageTitle = ingested.media.kind === 'page' ? await pageTitleOf(sourcePath) : null;
    const fileName = path.basename(sourcePath);
    const target = await showBoardIdFor(caller, pageTitle ?? (path.parse(fileName).name || fileName));
    if (!target.ok) return target.reply;
    const linked = isLinked ? await linkFor(target.boardId, sourcePath, caller.id) : null;
    if (linked && !linked.ok) return linked.reply;
    const media = linked ? { ...ingested.media, link: { ...linked.link, syncedHash: ingested.media.asset } } : ingested.media;
    const card = { media, title: pageTitle ?? fileName, caption, near };
    const author: Author = { id: caller.id, name: caller.name };
    const reply = await placeShownCard(target.boardId, card, author, ingested.unloaded);
    if (reply.status === 200 && target.provisionalTitle !== null) {
      onBoardNamedProvisionally({ boardId: target.boardId, provisionalTitle: target.provisionalTitle, sessionId: caller.id, cardTitle: card.title, caption });
    }
    if (reply.status !== 200 || !('note' in reply.body) || media.mime !== 'text/markdown') return reply;
    if (!await isAllProseMarkdown(sourcePath)) return reply;
    return { ...reply, body: { ...reply.body, note: `${reply.body.note} ${ALL_PROSE_MARKDOWN_NOTE}` } };
  }

  function drawnStrokeRectOf(board: Board, elementId: string, pinnedOffsetY: number): Rect[] {
    const element = board.elements.get(elementId);
    if (element?.kind !== 'stroke') return [];
    const xs = element.points.filter((_, index) => index % 2 === 0);
    const ys = element.points.filter((_, index) => index % 2 === 1);
    const halfWidth = (element.width ?? 3) / 2;
    const left = Math.min(...xs) - halfWidth;
    const top = Math.min(...ys) - halfWidth + pinnedOffsetY;
    return [{ x: left, y: top, width: Math.max(...xs) + halfWidth - left, height: Math.max(...ys) + halfWidth + pinnedOffsetY - top }];
  }

  function isSlideBox(board: Board, boxId: string | null): boxId is string {
    const element = boxId ? board.elements.get(boxId) : undefined;
    return element?.kind === 'box' && element.shape !== 'note';
  }

  async function slideChainReplyOf(board: Board): Promise<OperatorReply> {
    const wires = [...board.elements.valuesOfKind('wire')].flatMap((wire) => {
      const from = boxIdOfEnd(wire.from);
      const to = boxIdOfEnd(wire.to);
      return isSlideBox(board, from) && isSlideBox(board, to) && from !== to ? [{ from, to }] : [];
    });
    const boxIds = [...new Set(wires.flatMap(({ from, to }) => [from, to]))];
    try {
      const pins = await tiles.pinPositionsOf(board, boxIds);
      const boxes = boxIds.flatMap((id) => {
        const laidOut = pins.laidOutBoxOf(id);
        return laidOut ? [{ id, rect: { x: laidOut.x, y: laidOut.y, width: laidOut.width, height: laidOut.height } }] : [];
      });
      return { ok: true, error: null, slides: { boxes, wires } };
    } catch (error: unknown) {
      logger.warn(`[whiteboard] board ${board.id} could not locate its slides: ${errorMessage(error)}`);
      return { ok: false, error: 'Glimmervoid could not lay out the board to find its slides.' };
    }
  }

  async function drawnRectsIn(board: Board, view: Rect, pinnedOffsetY: number): Promise<Rect[] | null> {
    try {
      const { elementIds } = await tiles.regionOf(board, view, false);
      const pins = await tiles.pinPositionsOf(board, elementIds);
      return elementIds.flatMap((elementId) => pins.laidOutBoxOf(elementId) ?? drawnStrokeRectOf(board, elementId, pinnedOffsetY));
    } catch (error: unknown) {
      logger.warn(`[whiteboard] board ${board.id} could not read what the operator's view holds to place a shown file: ${errorMessage(error)}`);
      return null;
    }
  }

  async function boxRectsOf(boardId: string, boxIds: readonly string[]): Promise<Record<string, Rect>> {
    const board = boxIds.length === 0 ? null : await loadedBoardOf(boardId);
    if (!board) return {};
    const pins = await tiles.pinPositionsOf(board, [...new Set(boxIds)]);
    return Object.fromEntries(boxIds.flatMap((boxId) => {
      const laidOut = pins.laidOutBoxOf(boxId);
      return laidOut ? [[boxId, { x: laidOut.x, y: laidOut.y, width: laidOut.width, height: laidOut.height }]] : [];
    }));
  }

  async function ownCardNear(board: Board, sessionId: string, pinnedOffsetY: number): Promise<{ rect: Rect; boxesNear: Rect[] } | null> {
    const newestOwnCardId = ownShownCardIdsOf(board, sessionId).at(-1);
    if (newestOwnCardId === undefined) return null;
    return boxNear(board, newestOwnCardId, pinnedOffsetY);
  }

  function boxIdsPutBy(boardId: string, ops: readonly Op[]): string[] {
    const board = recordsByBoardId.get(boardId)?.board;
    if (!board) return [];
    return [...new Set(ops.flatMap((op) => (op.op === 'add' || op.op === 'set' ? elementIdsNamedBy(op) : [])))].filter((elementId) => board.elements.get(elementId)?.kind === 'box');
  }

  function newestWrittenBoxIdOf(board: Board, sessionId: string): string | null {
    const writtenIds = [...writtenIdsByBoardIdBySessionId.get(sessionId)?.get(board.id) ?? []];
    return writtenIds.findLast((elementId) => board.elements.get(elementId)?.kind === 'box') ?? null;
  }

  function rootSessionIdOf(sessionId: string): string {
    const ancestorIds = ancestorIdsOf(sessionId);
    const savedRootId = [sessionId, ...ancestorIds].map((familyId) => rootIdBySessionId.get(familyId)).find((rootId) => rootId !== undefined);
    return savedRootId ?? ancestorIds.at(-1) ?? sessionId;
  }

  async function rememberRootOf(sessionId: string): Promise<void> {
    await sessionAreaStore.load();
    const rootId = rootSessionIdOf(sessionId);
    if (rootId === sessionId || rootIdBySessionId.get(sessionId) === rootId) return;
    rootIdBySessionId.set(sessionId, rootId);
    await persistSessionAreas();
  }

  function isSharedWithOtherSessions(record: BoardRecord, sessionId: string): boolean {
    const ownRootId = rootSessionIdOf(sessionId);
    const isOther = (otherId: string | null | undefined) => typeof otherId === 'string' && rootSessionIdOf(otherId) !== ownRootId;
    if (isOther(record.createdBy) || Object.keys(record.cursorBySessionId).some(isOther)) return true;
    return [...record.board.elements.values()].some((element) => element.kind === 'box' && element.media?.source?.from === 'file' && isOther(element.media.source.sessionId));
  }

  function isFamilyOf(sessionId: string): (otherId: string) => boolean {
    const rootId = rootSessionIdOf(sessionId);
    return (otherId) => rootSessionIdOf(otherId) === rootId;
  }

  async function reserveArea(boardId: string, sessionId: string, areaLeftWhenFirst: number): Promise<number> {
    await rememberRootOf(sessionId);
    const areaLeftByRootId = areaLeftByRootSessionIdByBoardId.get(boardId) ?? new Map<string, number>();
    areaLeftByRootSessionIdByBoardId.set(boardId, areaLeftByRootId);
    const rootId = rootSessionIdOf(sessionId);
    const reserved = areaLeftByRootId.get(rootId);
    if (reserved !== undefined) return reserved;
    const areaLeft = Math.round(Math.max(areaLeftWhenFirst, ...[...areaLeftByRootId.values()].map((otherLeft) => otherLeft + SESSION_AREA_WIDTH)));
    areaLeftByRootId.set(rootId, areaLeft);
    await persistSessionAreas();
    return areaLeft;
  }

  function otherAreaRectsOf(boardId: string, sessionId: string): Rect[] {
    const rootId = rootSessionIdOf(sessionId);
    return [...areaLeftByRootSessionIdByBoardId.get(boardId) ?? []].flatMap(([otherRootId, areaLeft]) => (otherRootId === rootId ? [] : [{ x: areaLeft, y: -SESSION_AREA_REACH, width: SESSION_AREA_WIDTH, height: 2 * SESSION_AREA_REACH }]));
  }

  async function areaOriginFor(board: Board, sessionId: string, { bounds, pinnedOffsetY }: LayoutSummary['chrome']): Promise<{ x: number; y: number }> {
    const contentRight = board.elements.size === 0 ? EMPTY_BOARD_ORIGIN.x : bounds.x + bounds.width + SESSION_AREA_GAP;
    const areaLeft = await reserveArea(board.id, sessionId, contentRight);
    const top = { x: areaLeft, y: Math.round(EMPTY_BOARD_ORIGIN.y + pinnedOffsetY) };
    const boxesAtTop = await drawnRectsIn(board, { ...top, width: SESSION_AREA_WIDTH, height: OWN_CARD_REACH }, pinnedOffsetY);
    if (boxesAtTop?.length === 0) return top;
    return { x: areaLeft, y: Math.round(bounds.y + bounds.height + SESSION_AREA_GAP) };
  }

  async function boxNear(board: Board, boxId: string, pinnedOffsetY: number): Promise<{ rect: Rect; boxesNear: Rect[] } | null> {
    const rect = await tiles.pinPositionsOf(board, [boxId]).then((pins) => pins.laidOutBoxOf(boxId) ?? null, () => null);
    if (!rect) return null;
    const region = { x: rect.x - OWN_CARD_REACH, y: rect.y - OWN_CARD_REACH, width: rect.width + 2 * OWN_CARD_REACH, height: rect.height + 2 * OWN_CARD_REACH };
    const boxesNear = await drawnRectsIn(board, region, pinnedOffsetY);
    return boxesNear ? { rect, boxesNear } : null;
  }

  function placeShownCard(boardId: string, card: ShownCard, author: Author, unloaded: readonly UnloadedReference[]): Promise<WhiteboardReply> {
    return changeRecord(boardId, async (record) => {
      const layout = await tiles.summaryOf(record.board).catch((error: unknown) => {
        logger.warn(`[whiteboard] board ${record.board.id} could not be laid out to place a shown file: ${errorMessage(error)}`);
        return null;
      });
      if (!layout) return { ok: false, reply: refusal(503, 'the board layout could not be read, so nothing was shown; try again') };
      const { bounds: contentBounds, pinnedOffsetY } = layout.chrome;
      const lastOperatorView = tiles.operatorViewOf(record.board.id)?.view ?? null;
      const drawnInView = lastOperatorView ? await drawnRectsIn(record.board, lastOperatorView, pinnedOffsetY) : null;
      const operatorView = drawnInView ? lastOperatorView : null;
      const shownCardNear = card.near === null ? await ownCardNear(record.board, author.id, pinnedOffsetY) : null;
      await rememberRootOf(author.id);
      const studioBoardId = await studioBoardIdOf(author.id).catch(() => null);
      const isInOwnArea = card.near === null && studioBoardId !== record.board.id && isSharedWithOtherSessions(record, author.id);
      const writtenBoxId = isInOwnArea && !shownCardNear ? newestWrittenBoxIdOf(record.board, author.id) : null;
      const anchorCard = writtenBoxId ? await boxNear(record.board, writtenBoxId, pinnedOffsetY) : shownCardNear;
      const ownAreaOrigin = isInOwnArea ? await areaOriginFor(record.board, author.id, layout.chrome) : null;
      const ownCard = anchorCard && isInOwnArea ? { ...anchorCard, boxesNear: [...anchorCard.boxesNear, ...otherAreaRectsOf(record.board.id, author.id)] } : anchorCard;
      const shownBox = shownBoxOp(record.board, { contentBounds, pinnedOffsetY, operatorView, boxesInView: drawnInView ?? [], ownCard, ownAreaOrigin, isFamily: isFamilyOf(author.id) }, card, author);
      if (!shownBox.ok) return { ok: false, reply: refusal(400, `${shownBox.error}, so nothing changed`) };
      const { op, frameOp, boxId, isUpdate } = shownBox;
      const framed = frameOp ? await applyOpsToRecord(record, [op, frameOp], author) : null;
      const isFramedCleanly = framed?.ok === true && !unreadChangeRefusalOf(record, author.id, framed.staged.afterById);
      const applied = isFramedCleanly && framed ? framed : await applyOpsToRecord(record, [op], author);
      if (!applied.ok) return { ok: false, reply: refusal(400, `${applied.error}, so nothing changed`) };
      const unreadRefusal = isUpdate ? shownCardUpdateRefusalOf(record, author.id, boxId) : unreadChangeRefusalOf(record, author.id, applied.staged.afterById);
      if (unreadRefusal) return { ok: false, reply: refusal(409, `${unreadRefusal}, so nothing changed`) };
      const { board } = applied.record;
      const linkNote = card.media.link ? `, linked to ${card.media.link.path}: the card follows every change to that file live, and an operator save writes it` : '';
      const note = withUnloadedNote(`${isUpdate ? 'updated' : 'showed'} ${card.title} ${isUpdate ? 'in place in' : 'as'} box ${boxId} on board "${board.title}" (${board.id})${linkNote}, where the operator sees it; show the same file again to update this card, or change it with whiteboard put`, unloaded);
      const reply = withBoardLink({ status: 200, body: { ok: true, board: summaryOf(applied.record, now()), note } }, board.id, [boxId]);
      return { ok: true, record: applied.record, reply, patch: applied.patch, staged: applied.staged };
    });
  }

  async function joinRefusalForShow(boardId: string, sessionId: string): Promise<WhiteboardReply | null> {
    if (sessionId in (recordsByBoardId.get(boardId)?.cursorBySessionId ?? {})) return null;
    const reply = await changeRecord(boardId, (record) => {
      const joined = connectSession(record, sessionId);
      return { ok: true, record: joined, reply: connectionReply(joined, PUT_GUIDE) };
    });
    return reply.status === 200 ? null : reply;
  }

  async function studioBoardOf(sessionId: string): Promise<{ ok: true; record: BoardRecord | null } | { ok: false; reply: WhiteboardReply }> {
    const lookup = await studioBoardIdOf(sessionId).then((boardId) => ({ boardId, error: null }), (error: unknown) => ({ boardId: null, error: errorMessage(error) }));
    if (lookup.error !== null) return { ok: false, reply: refusal(503, `a Studio session shows and draws on its repo's code map, and the map board could not be found (${lookup.error}), so nothing changed; try again`) };
    if (lookup.boardId === null) return { ok: true, record: null };
    const record = recordsByBoardId.get(lookup.boardId);
    if (!record) return { ok: false, reply: refusal(503, 'a Studio session shows and draws on its repo\'s code map, and the map board is not loaded, so nothing changed; try again') };
    return { ok: true, record };
  }

  function ancestorIdsOf(sessionId: string): string[] {
    const ancestorIds: string[] = [];
    let parentId = parentIdOf(sessionId);
    while (parentId !== null && parentId !== sessionId && !ancestorIds.includes(parentId)) {
      ancestorIds.push(parentId);
      parentId = parentIdOf(parentId);
    }
    return ancestorIds;
  }

  function ownBoardOf(sessionId: string): BoardRecord | null {
    const attached = attachedRecordOf(sessionId);
    if (attached) return attached;
    const pickedBoardId = pickShowBoardId([...recordsByBoardId.values()], sessionId);
    return pickedBoardId === null ? null : recordsByBoardId.get(pickedBoardId) ?? null;
  }

  function sessionBoardOf(sessionId: string): BoardRecord | null {
    const ancestorIds = ancestorIdsOf(sessionId);
    if (ancestorIds.length === 0) return ownBoardOf(sessionId);
    return attachedRecordOf(sessionId) ?? ancestorIds.map(ownBoardOf).find((board) => board !== null) ?? ownBoardOf(sessionId);
  }

  function createFamilyBoardFor(caller: WhiteboardCaller, title: string): Promise<WhiteboardReply> {
    const rootAncestorId = ancestorIdsOf(caller.id).at(-1);
    if (rootAncestorId === undefined) return createBoardFor(caller, title);
    const rootAncestor: WhiteboardCaller = { id: rootAncestorId, name: caller.name, project: projectOf(rootAncestorId) ?? caller.project };
    return createBoardFor(rootAncestor, title, [caller.id]);
  }

  async function isStudioBoardOfAnyone(record: BoardRecord): Promise<boolean> {
    const studioBoardIds = await Promise.all(Object.keys(record.cursorBySessionId).map(studioBoardIdOf));
    return studioBoardIds.includes(record.board.id);
  }

  async function joinProjectBoard(caller: WhiteboardCaller, project: string): Promise<WhiteboardReply | null> {
    const rootId = rootSessionIdOf(caller.id);
    await sessionAreaStore.load();
    const boardIds = projectBoardIdsInJoinOrder(recordsByBoardId.values(), project, now());
    for (const boardId of boardIds) {
      const loading = await loadedRecordOf(boardId);
      if (!loading.ok && loading.reply.status === 503) return loading.reply;
      if (!loading.ok) continue;
      const studioLookup = await isStudioBoardOfAnyone(loading.record).then((isStudioBoard) => ({ isStudioBoard, error: null }), (error: unknown) => ({ isStudioBoard: false, error: errorMessage(error) }));
      if (studioLookup.error !== null) return refusal(503, `whether board "${loading.record.board.title}" is a code map could not be read (${studioLookup.error}), so nothing changed; try again, or whiteboard connect ${boardId} to draw on it anyway`);
      if (studioLookup.isStudioBoard) continue;
      const sharedBefore = await sharedStateOf(boardId);
      if (!await markShared(boardId)) return refusal(503, `that board "${loading.record.board.title}" is shared could not be saved, so nothing changed; try again`);
      const isRootLive = projectOf(rootId) !== null;
      const alsoConnectedSessionIds = rootId !== caller.id && isRootLive ? [rootId] : [];
      const joined = await connectBoard(boardId, caller.id, project, { isAutoJoin: true, alsoConnectedSessionIds });
      if (joined.status === 404) continue;
      if (joined.status !== 200 && sharedBefore === 'unshared') await unmarkShared(boardId);
      return joined;
    }
    return null;
  }

  function joinOrCreateBoardFor(caller: WhiteboardCaller, title: string): Promise<{ reply: WhiteboardReply; isCreated: boolean }> {
    const project = projectOf(rootSessionIdOf(caller.id)) ?? caller.project;
    return projectJoinQueue.run(projectKeyOf(project), async () => {
      const sessionBoard = sessionBoardOf(caller.id);
      const isOnHealthyBoard = sessionBoard !== null && (await loadedRecordOf(sessionBoard.board.id)).ok;
      const joined = isOnHealthyBoard ? await connectBoard(sessionBoard.board.id, caller.id, caller.project, { isAutoJoin: true }) : await joinProjectBoard(caller, project);
      if (joined) return { reply: joined, isCreated: false };
      const reply = await createFamilyBoardFor(caller, title);
      if (reply.body.ok && 'board' in reply.body) await reserveArea(reply.body.board.id, caller.id, EMPTY_BOARD_ORIGIN.x);
      return { reply, isCreated: true };
    });
  }

  async function joinOrCreateForNew(caller: WhiteboardCaller, title: string): Promise<WhiteboardReply> {
    const { reply, isCreated } = await joinOrCreateBoardFor(caller, title);
    if (isCreated || !reply.body.ok || !('board' in reply.body)) return reply;
    const boardId = reply.body.board.id;
    const loading = await loadedRecordOf(boardId);
    if (!loading.ok) return reply;
    const { board } = loading.record;
    const layout = await tiles.summaryOf(board).catch(() => null);
    if (!layout) return reply;
    const origin = await areaOriginFor(board, caller.id, layout.chrome);
    const at = `{"x":${origin.x},"y":${Math.round(origin.y - layout.chrome.pinnedOffsetY)}}`;
    const note = `the sessions of this project share board "${board.title}" (${boardId}), so no new board was made and this session is now on it; draw in an area of its own from place {"at":${at}} rightward, put a frame titled for this work around it, and leave other sessions' areas alone. ${PUT_GUIDE}`;
    return { ...reply, body: { ...reply.body, note } };
  }

  function whyNoNewBoardFor(caller: WhiteboardCaller, sessionBoard: BoardRecord): string {
    const { title: boardTitle, id } = sessionBoard.board;
    const boardNamed = `board "${boardTitle}" (${id})`;
    const drawOnIt = `so no new board was made; draw on it with whiteboard get ${id} and whiteboard put`;
    if (sessionBoard === attachedRecordOf(caller.id)) return `the operator opened ${boardNamed} beside this session, ${drawOnIt}`;
    if (ancestorIdsOf(caller.id).length > 0) return `the session that spawned this one is on ${boardNamed}, where the operator sees it, and a spawned session draws only there, ${drawOnIt}`;
    return `this session is already on ${boardNamed}, ${drawOnIt}, or whiteboard disconnect ${id} (and from any other board this session is on) first if this work needs a board of its own`;
  }

  async function createUnlessOnBoard(caller: WhiteboardCaller, title: string): Promise<WhiteboardReply> {
    const studioLookup = await studioBoardOf(caller.id);
    if (!studioLookup.ok) return studioLookup.reply;
    const studioBoard = studioLookup.record?.board;
    if (studioBoard) return refusal(409, `a Studio session shows and draws on its repo's code map, board "${studioBoard.title}" (${studioBoard.id}), where the operator watches it, so no new board was made; draw on it with whiteboard get ${studioBoard.id} and whiteboard put`);
    const sessionBoard = sessionBoardOf(caller.id);
    if (!sessionBoard) return joinOrCreateForNew(caller, title);
    const loading = await loadedRecordOf(sessionBoard.board.id);
    const isSessionBoardDamaged = !loading.ok && loading.reply.body.ok === false && loading.reply.body.error === DAMAGED_BOARD_TEXT;
    if (isSessionBoardDamaged) return createFamilyBoardFor(caller, title);
    return refusal(409, whyNoNewBoardFor(caller, sessionBoard));
  }

  async function exportedBoardFile(boardId: string): Promise<{ ok: true; bytes: Buffer; title: string } | { ok: false; status: number; error: string }> {
    const loading = await loadedRecordOf(boardId);
    if (!loading.ok) return { ok: false, status: loading.reply.status, error: loading.reply.body.ok ? 'the board could not be read' : loading.reply.body.error };
    const packed = await boardFileBytes(loading.record.board, assets);
    return packed.ok ? { ...packed, title: loading.record.board.title } : packed;
  }

  async function exportBoardForAgent(boardId: string): Promise<WhiteboardReply> {
    const exported = await exportedBoardFile(boardId);
    if (!exported.ok) return refusal(exported.status, exported.error);
    const written = await writeBoardFile(path.join(boardsRoot, EXPORTS_FOLDER_NAME), boardId, exported.bytes);
    if (!written.ok) return refusal(written.status, written.error);
    const record = recordsByBoardId.get(boardId);
    if (!record) return refusal(404, DELETED_BOARD_TEXT);
    const note = `wrote board "${exported.title}" with its media to ${written.wrote}; copy that file to share it, and the other Glimmervoid opens it with whiteboard import`;
    return { status: 200, body: { ok: true, board: summaryOf(record, now()), wrote: written.wrote, note } };
  }

  async function importBoardFile(gzipped: Buffer, importerId: string | null, project: string | null = null): Promise<WhiteboardReply> {
    await loaded;
    const parsed = await parseBoardFile(gzipped);
    if (!parsed.ok) return refusal(parsed.status, parsed.error);
    const adopted = await adoptBoardFileAssets(parsed.file, assets);
    if (!adopted.ok) return refusal(adopted.status, adopted.error);
    const elements = importedElementsOf(parsed.file, adopted.adoptedByExportedFilename);
    if ('error' in elements) return refusal(400, `the board file is damaged: ${elements.error}`);
    const { title, caption, legend } = parsed.file.board;
    const boardId = parsed.file.board.id ?? newBoardId();
    const otherTitles = new Set([...recordsByBoardId.values()].filter((record) => record.board.id !== boardId).map((record) => record.board.title));
    if (recordsByBoardId.has(boardId)) return overwriteBoardFromFile(boardId, { title: nextCopyTitle(title, otherTitles), caption, legend, elements }, importerId);
    const filedProject = isCodeMapBoardTitle(title) ? null : project;
    if (filedProject !== null) {
      const existing = await findActiveProjectBoardId(filedProject);
      if (!existing.ok) return existing.reply;
      if (existing.boardId !== null) return overwriteBoardFromFile(existing.boardId, { title: nextCopyTitle(title, otherTitles), caption, legend, elements }, importerId);
    }
    deletedBoardIds.delete(boardId);
    const nowMs = now();
    const startingBoard: Board = { ...createBoard({ id: boardId, title: nextCopyTitle(title, otherTitles), nowMs, project: filedProject }), caption, legend };
    const staged = stageOps(startingBoard, addOpsOf(elements), OPERATOR_AUTHOR, nowMs, null);
    if (!staged.ok) return refusal(400, `the board file is damaged: ${staged.error}`);
    const mediaRefusal = stagedRefusalOf(startingBoard, staged.afterById);
    if (mediaRefusal) return refusal(400, `the board file is damaged: ${mediaRefusal}`);
    staged.commit();
    const record: BoardRecord = { board: staged.board, log: [], cursorBySessionId: {}, createdBy: null };
    return saveNewRecord(record, 'imported', `imported board "${record.board.title}" (${record.board.id}); read it with whiteboard get ${record.board.id}`);
  }

  async function overwriteBoardFromFile(boardId: string, content: BoardContent, importerId: string | null): Promise<WhiteboardReply> {
    const refusalOf: PutRefusalCheck = (recordBefore, afterById) => (importerId === null ? null : unreadChangeRefusalOf(recordBefore, importerId, afterById));
    const applied = await applyPut(boardId, (current) => boardDiffOps(current, content), OPERATOR_AUTHOR, { confirmsRefs: false, refusalOf });
    if (applied.status !== 200) return applied;
    const record = recordsByBoardId.get(boardId);
    if (!record) return refusal(404, DELETED_BOARD_TEXT);
    const note = `board "${content.title}" (${boardId}) is now the version in the board file; read it with whiteboard get ${boardId}`;
    return { status: 200, body: { ok: true, board: summaryOf(record, now()), note } };
  }

  async function importBoardForAgent(caller: WhiteboardCaller, requestedPath: string): Promise<WhiteboardReply> {
    const read = await readBoardFileAt(path.resolve(caller.cwd ?? boardsRoot, requestedPath));
    if (!read.ok) return refusal(read.status, read.error);
    return importBoardFile(read.bytes, caller.id, caller.project);
  }

  async function readPlanBoard(caller: WhiteboardCaller, boardRef: string): Promise<{ ok: true; board: Board; summary: BoardSummary } | { ok: false; reply: WhiteboardReply }> {
    await loaded;
    const found = findBoardId(boardRef, caller.project);
    if (!found.ok) return found;
    await adoptIfUnfiled(found.boardId, caller.project);
    const board = await loadedBoardOf(found.boardId);
    const record = recordsByBoardId.get(found.boardId);
    if (board === null || !record) return { ok: false, reply: refusal(404, DELETED_BOARD_TEXT) };
    return { ok: true, board, summary: summaryOf(record, now()) };
  }

  function isCodeMapWithheldFrom(caller: WhiteboardCaller, boardId: string): boolean {
    const record = recordsByBoardId.get(boardId);
    if (!record || !isCodeMapBoardTitle(record.board.title)) return false;
    return caller.id !== CODEMAP_AUTHOR.id && !reachesCodeMap(caller.id);
  }

  async function handleAgent(caller: WhiteboardCaller, request: BoardAgentRequest): Promise<WhiteboardReply> {
    await loaded;
    if (request.sub === 'new') return withLinkToItsBoard(await createUnlessOnBoard(caller, request.title));
    if (request.sub === 'attach') return attachMedia(caller, request.path);
    if (request.sub === 'show') return showOnBoard(caller, request.path, request.caption?.trim() || null, request.link === true, request.near ?? null);
    if (request.sub === 'import') return importBoardForAgent(caller, request.path);
    if (request.sub === 'list') {
      const nowMs = now();
      const listed = [...recordsByBoardId.values()].filter((record) => !isCodeMapWithheldFrom(caller, record.board.id) && (request.all === true || isListedFor(record, caller.project, nowMs)));
      return { status: 200, body: { ok: true, boards: listed.map((record) => summaryOf(record, nowMs)) } };
    }
    const found = findBoardId(request.board, caller.project);
    if (!found.ok) return found.reply;
    if (request.sub !== 'disconnect' && isCodeMapWithheldFrom(caller, found.boardId)) return refusal(403, 'the Code map board belongs to Studio, and this session is not a Studio session');
    if (request.sub !== 'delete') await adoptIfUnfiled(found.boardId, caller.project);
    const author: Author = { id: caller.id, name: caller.name };
    switch (request.sub) {
      case 'connect': return withBoardLink(await connectBoard(found.boardId, caller.id, caller.project), found.boardId);
      case 'disconnect': return disconnectBoard(found.boardId, caller.id);
      case 'get': return withBoardLink(await readBoard(found.boardId, caller.id, request), found.boardId);
      case 'query': return queryBoard(found.boardId, request);
      case 'put': return withBoardLink(await reviewedPut(found.boardId, request.ops, author, { isAgentWritten: true }), found.boardId, boxIdsPutBy(found.boardId, request.ops));
      case 'doc': return readDocOf(found.boardId, request.box);
      case 'delete': return deleteProjectBoard(found.boardId, caller);
      case 'export': return exportBoardForAgent(found.boardId);
    }
  }

  async function putWithoutReadCheck(caller: WhiteboardCaller, boardRef: string, ops: readonly Op[]): Promise<WhiteboardReply> {
    await loaded;
    const found = findBoardId(boardRef, caller.project);
    if (!found.ok) return found.reply;
    await adoptIfUnfiled(found.boardId, caller.project);
    return reviewedPut(found.boardId, ops, { id: caller.id, name: caller.name }, { isAgentWritten: false });
  }

  async function putAsks(boardId: string, ops: readonly Op[], author: Author): Promise<WhiteboardReply> {
    await loaded;
    return applyPut(boardId, () => ops, { ...author, setsAsks: true }, { confirmsRefs: false, isAuthoring: false });
  }

  async function anchorNear(board: Board, card: ServerCard, pinnedOffsetY: number): Promise<{ rect: Rect; boxesNear: Rect[] } | null> {
    const anchorBoxId = card.anchorBoxId !== null && board.elements.get(card.anchorBoxId)?.kind === 'box' ? card.anchorBoxId : null;
    if (anchorBoxId === null) return ownCardNear(board, card.ownerSessionId, pinnedOffsetY);
    return boxNear(board, anchorBoxId, pinnedOffsetY);
  }

  async function newServerCardOp(record: BoardRecord, card: ServerCard): Promise<{ ok: true; op: Op } | { ok: false; reply: WhiteboardReply }> {
    const layout = await tiles.summaryOf(record.board).catch((error: unknown) => {
      logger.warn(`[whiteboard] board ${record.board.id} could not be laid out to place a pull request card: ${errorMessage(error)}`);
      return null;
    });
    if (!layout) return { ok: false, reply: refusal(503, 'the board layout could not be read, so no pull request card was placed') };
    const { bounds: contentBounds, pinnedOffsetY } = layout.chrome;
    const lastOperatorView = tiles.operatorViewOf(record.board.id)?.view ?? null;
    const drawnInView = lastOperatorView ? await drawnRectsIn(record.board, lastOperatorView, pinnedOffsetY) : null;
    const operatorView = drawnInView ? lastOperatorView : null;
    const ownCard = await anchorNear(record.board, card, pinnedOffsetY);
    const at = serverCardPoint(record.board, { contentBounds, pinnedOffsetY, operatorView, boxesInView: drawnInView ?? [], ownCard }, card.height);
    const box = BoxInput.safeParse({ kind: 'box', id: card.boxId, ...card.fields, width: SHOWN_BOX_WIDTH, height: card.height, place: { at } });
    if (!box.success) return { ok: false, reply: refusal(400, `box ${card.boxId} could not be built: ${box.error.issues[0]?.message ?? 'invalid box'}`) };
    return { ok: true, op: { op: 'add', element: box.data } };
  }

  async function putPrCard(boardId: string, card: ServerCard): Promise<WhiteboardReply> {
    await loaded;
    const author: Author = { id: card.ownerSessionId, name: 'Glimmervoid', setsPullRequests: true };
    return changeRecord(boardId, async (record) => {
      const isPlaced = record.board.elements.get(card.boxId)?.kind === 'box';
      const built = isPlaced ? { ok: true as const, op: { op: 'set' as const, id: card.boxId, fields: card.fields } } : await newServerCardOp(record, card);
      if (!built.ok) return { ok: false, reply: built.reply };
      const applied = await applyOpsToRecord(record, [built.op], author, { isAuthoring: false });
      if (!applied.ok) return { ok: false, reply: refusal(400, `${applied.error}, so nothing changed`) };
      return { ok: true, record: applied.record, reply: { status: 200, body: { ok: true, board: summaryOf(applied.record, now()), note: `pull request card ${card.boxId} ${isPlaced ? 'updated' : 'placed'}` } }, patch: applied.patch, staged: applied.staged };
    });
  }

  async function loadedBoardOf(boardId: string): Promise<Board | null> {
    const loading = await loadedRecordOf(boardId);
    return loading.ok ? loading.record.board : null;
  }

  const rendersRoot = path.join(boardsRoot, RENDERS_FOLDER_NAME);
  const layouts: WhiteboardLayouts = {
    rendersRoot,
    isBoardDeleted: (boardId) => deletedBoardIds.has(boardId),
    findBoardId: async (ref, callerProject) => {
      await loaded;
      return findBoardId(ref, callerProject);
    },
    readingOf: async (boardId) => {
      const board = await loadedBoardOf(boardId);
      if (!board) return null;
      const summary = await tiles.summaryOf(board);
      return { title: board.title, version: board.version, plan: planSteps(board), layoutWarnings: summary.warnings };
    },
    summaryOf: async (boardId) => {
      const board = await loadedBoardOf(boardId);
      return board ? tiles.summaryOf(board) : null;
    },
    boxRectsOf,
    pictureImagesOf: async (boardId, options) => {
      const board = await loadedBoardOf(boardId);
      return board ? tiles.pictureImagesOf(board, options) : null;
    },
    pictureOf: async (boardId, dataUriByAssetId, options) => {
      const board = await loadedBoardOf(boardId);
      return board ? tiles.pictureOf(board, dataUriByAssetId, options) : null;
    },
  };

  async function warmEditPathOf(boardId: string): Promise<Board | null> {
    const loading = await loadedRecordOf(boardId);
    if (!loading.ok) return null;
    await tiles.hold(loading.record.board).catch((error: unknown) => {
      logger.warn(`[whiteboard] board ${boardId} could not be readied for its first edit: ${errorMessage(error)}`);
    });
    return loading.record.board;
  }

  async function sendBackdropAfterWarming(...[viewer, request, openSteps]: Parameters<BoardTileService['view']>): Promise<void> {
    const warmedBoard = await warmEditPathOf(request.boardId);
    if (!warmedBoard || !backdropOfBoard(warmedBoard) || !tiles.isViewing(viewer, request.boardId)) return;
    const latestView = tiles.operatorViewOf(request.boardId);
    await tiles.view(viewer, latestView ? { ...request, view: latestView.view, lod: latestView.lod, scale: latestView.scale } : request, openSteps);
  }

  async function openAsksOf(boardId: string): Promise<Omit<OpenBoardAsk, 'askerName' | 'alsoAskedByNames' | 'askerSessionIds'>[]> {
    const board = await loadedBoardOf(boardId);
    if (!board) return [];
    const askBoxes = [...board.elements.valuesOfKind('box')].flatMap((box) => (box.ask === null ? [] : [{ askBoxId: box.id, ask: box.ask }]));
    if (askBoxes.length === 0) return [];
    const pins = await tiles.pinPositionsOf(board, askBoxes.map(({ askBoxId }) => askBoxId));
    return askBoxes.flatMap(({ askBoxId, ask }) => {
      const laidOut = pins.laidOutBoxOf(askBoxId);
      return laidOut ? [{ askBoxId, ask, rect: { x: laidOut.x, y: laidOut.y, width: laidOut.width, height: laidOut.height } }] : [];
    });
  }

  const tilesOnFirstUse: WhiteboardPort['tiles'] = {
    view: async (viewer, request) => {
      const openSteps = openStepLogs.openStepLogOf(request.boardId);
      await loaded;
      openSteps.mark('heads ready');
      if (await tiles.viewCached(viewer, request, openSteps)) {
        openSteps.logIfBoardLoaded(false);
        void sendBackdropAfterWarming(viewer, request, openSteps);
        return;
      }
      openSteps.mark('saved layout tried');
      const startsLoad = unloadedBoardIds.has(request.boardId) && !loadingByBoardId.has(request.boardId);
      await loadedRecordOf(request.boardId, startsLoad ? openSteps : undefined);
      if (startsLoad) openSteps.mark('board record built');
      await tiles.view(viewer, request, openSteps);
      openSteps.logIfBoardLoaded(startsLoad);
    },
    forget: tiles.forget,
    operatorViewOf: tiles.operatorViewOf,
  };

  return { loaded, assets, handleAgent, layoutChecksOf, layoutFreshnessOf, putWithoutReadCheck, putAsks, putPrCard, openAsksOf, boardOf: loadedBoardOf, boxRectsOf, readPlanBoard, handleOperator, retitleProvisionalBoard, forgetSession, forgetClosedSessions, fileUnfiledBoards, followLinkedFolders, stopFollowingLinkedFolders, close, takeBoardNotice, isConnected, snapshotMessage, tiles: tilesOnFirstUse, layouts };
}

export { createWhiteboardWiring, WHITEBOARDS_FOLDER_NAME };
export type { ProvisionalBoardNaming, WhiteboardLayouts, WhiteboardPort, WhiteboardReply };
