import type { SessionDoc } from '#shared/contracts/session.ts';
import type { DisplayElement, DisplayTone, SessionDisplay, TableCell } from '#shared/contracts/session-displays.ts';
import type { MeterTone } from '../ui/meter-core.ts';
import { DISPLAY_ZONES, flowRanksOf, isStructuredChoicesElement } from '#shared/contracts/session-displays.ts';
import { normalizedHttpUrl } from '#shared/http-url.ts';
import { findUrls } from '#shared/link-detect-core.ts';

export type DisplayPaneItem =
  | { kind: 'display'; key: string; at: number; display: SessionDisplay }
  | { kind: 'doc'; key: string; at: number; doc: SessionDoc };


const NUMBER_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const DEFAULT_PROGRESS_MAX = 100;
export const LINE_CHART_WIDTH = 100;
export const LINE_CHART_HEIGHT = 40;

const TAG_TONE_BY_DISPLAY_TONE = { good: 'accent', warn: 'warning', bad: 'failed', neutral: 'neutral' } as const satisfies Record<DisplayTone, string>;

const METER_TONE_BY_DISPLAY_TONE = { good: 'accent', warn: 'waiting', bad: 'failed', neutral: 'muted' } as const satisfies Record<DisplayTone, MeterTone>;

export const PICTURE_MAX_HEIGHT = 560;
export const GALLERY_PICTURE_MAX_HEIGHT = 240;

export type TextRun = { kind: 'text'; text: string } | { kind: 'link'; text: string; href: string };

export function textRunsOf(text: string): TextRun[] {
  const runs: TextRun[] = [];
  let textStart = 0;
  for (const found of findUrls(text)) {
    const href = normalizedHttpUrl(found.url);
    if (href === null) continue;
    if (found.start > textStart) runs.push({ kind: 'text', text: text.slice(textStart, found.start) });
    runs.push({ kind: 'link', text: found.url, href });
    textStart = found.end;
  }
  if (textStart < text.length) runs.push({ kind: 'text', text: text.slice(textStart) });
  return runs;
}

export function displayCellText(cell: string | number): string {
  return typeof cell === 'number' ? NUMBER_FORMAT.format(cell) : cell;
}

export function shareOfLargest(value: number, largestValue: number): number {
  if (largestValue <= 0) return 0;
  return value / largestValue;
}

export function progressShare(value: number, max: number | undefined): number {
  return shareOfLargest(Math.min(value, max ?? DEFAULT_PROGRESS_MAX), max ?? DEFAULT_PROGRESS_MAX);
}

export function progressText(value: number, max: number | undefined): string {
  if (max === undefined) return `${displayCellText(value)}%`;
  return `${displayCellText(value)} of ${displayCellText(max)}`;
}

export function tagToneOf(tone: DisplayTone | undefined): (typeof TAG_TONE_BY_DISPLAY_TONE)[DisplayTone] {
  return TAG_TONE_BY_DISPLAY_TONE[tone ?? 'neutral'];
}

export function meterToneOf(tone: DisplayTone | undefined): MeterTone {
  return tone === undefined ? 'accent' : METER_TONE_BY_DISPLAY_TONE[tone];
}

type ElementsById = Readonly<Record<string, DisplayElement>>;

const ZONE_RANK = new Map<string, number>(DISPLAY_ZONES.map((zone, rank) => [zone, rank]));

export const DEFAULT_ZONE_TITLES = { summary: '', needs: 'Needs you', status: 'Status', detail: 'Detail' } as const;

export function orderedChildIdsOf(elements: ElementsById, childIds: readonly string[]): readonly string[] {
  const zoneRankOf = (childId: string): number => {
    const child = elements[childId];
    return child?.type === 'section' ? (ZONE_RANK.get(child.zone) ?? 0) : DISPLAY_ZONES.length;
  };
  if (!childIds.some((childId) => elements[childId]?.type === 'section')) return childIds;
  return [...childIds].sort((first, second) => zoneRankOf(first) - zoneRankOf(second));
}

function isAwaitingOperator(element: DisplayElement | undefined): boolean {
  if (element === undefined) return false;
  if (element.type === 'choices') return isStructuredChoicesElement(element) && element.answer === undefined;
  if (element.type === 'confirm') return element.outcome === undefined;
  if (element.type === 'checklist') return element.interactive === true && element.submission === undefined;
  if (element.type === 'form') return element.submission === undefined;
  return false;
}

type QuestionQueue = { shownId: string | null; position: number; count: number; questionIds: ReadonlySet<string> };

function isAlwaysMounted(element: DisplayElement): boolean {
  return element.type !== 'tabs' && !(element.type === 'section' && element.zone === 'detail');
}

function drawnOrderOf(elements: ElementsById, rootId: string, isWalkedInto: (element: DisplayElement) => boolean = () => true): string[] {
  const order: string[] = [];
  const pending = [rootId];
  for (let elementId = pending.shift(); elementId !== undefined; elementId = pending.shift()) {
    order.push(elementId);
    const element = elements[elementId];
    if (element !== undefined && 'children' in element && isWalkedInto(element)) pending.unshift(...orderedChildIdsOf(elements, element.children));
  }
  return order;
}

export function awaitingCountOf(elements: ElementsById, rootId: string): number {
  return drawnOrderOf(elements, rootId).filter((elementId) => isAwaitingOperator(elements[elementId])).length;
}

export function questionQueueOf(elements: ElementsById, rootId: string): QuestionQueue | null {
  const questionIds = drawnOrderOf(elements, rootId, isAlwaysMounted).filter((elementId) => {
    const element = elements[elementId];
    return element !== undefined && element.type === 'choices' && isStructuredChoicesElement(element);
  });
  if (questionIds.length < 2) return null;
  const openIds = questionIds.filter((questionId) => isAwaitingOperator(elements[questionId]));
  return { shownId: openIds[0] ?? null, position: questionIds.length - openIds.length + 1, count: questionIds.length, questionIds: new Set(questionIds) };
}

export function isChoiceDetailShown(option: { label: string; recommended?: boolean }, picked: readonly string[]): boolean {
  return picked.length === 0 ? option.recommended === true : picked.includes(option.label);
}

export function tableCellPartsOf(cell: TableCell | undefined): Exclude<TableCell, string | number> {
  return typeof cell === 'object' ? cell : { value: cell ?? '' };
}

export function drawnPictureSizeOf(natural: { width: number; height: number }, maxHeight: number): { width: number; height: number } {
  const scale = Math.min(1, maxHeight / natural.height);
  return { width: Math.max(1, Math.round(natural.width * scale)), height: Math.max(1, Math.round(natural.height * scale)) };
}

export function linePointsOf(values: readonly number[]): string {
  const lowest = Math.min(...values);
  const span = Math.max(...values) - lowest;
  const stepWidth = LINE_CHART_WIDTH / Math.max(values.length - 1, 1);
  return values.map((value, index) => {
    const heightShare = span === 0 ? 0.5 : (value - lowest) / span;
    return `${(index * stepWidth).toFixed(2)},${(LINE_CHART_HEIGHT - heightShare * LINE_CHART_HEIGHT).toFixed(2)}`;
  }).join(' ');
}

export function paneItemOf(display: SessionDisplay | null, docs: readonly SessionDoc[], closedAt: number | null): DisplayPaneItem | null {
  const shownAfter = closedAt ?? Number.NEGATIVE_INFINITY;
  const newestDoc = docs.reduce<SessionDoc | null>((newest, doc) => (doc.surfacedAt > shownAfter && (newest === null || doc.surfacedAt > newest.surfacedAt) ? doc : newest), null);
  const displayItem: DisplayPaneItem | null = display === null || display.postedAt <= shownAfter ? null : { kind: 'display', key: `display:${display.postedAt}`, at: display.postedAt, display };
  const docItem: DisplayPaneItem | null = newestDoc === null ? null : { kind: 'doc', key: `doc:${newestDoc.path}:${newestDoc.surfacedAt}`, at: newestDoc.surfacedAt, doc: newestDoc };
  if (displayItem === null) return docItem;
  if (docItem === null) return displayItem;
  return docItem.at > displayItem.at ? docItem : displayItem;
}

export function displayOfItem(item: DisplayPaneItem): SessionDisplay | undefined {
  return item.kind === 'display' ? item.display : undefined;
}

export function docOfItem(item: DisplayPaneItem): SessionDoc | undefined {
  return item.kind === 'doc' ? item.doc : undefined;
}

interface CodeRow {
  lineNumber: number;
  text: string;
  pinNumber: number | null;
}

export function codeRowsOf(code: string, firstLine: number | undefined, markedLines: readonly number[]): CodeRow[] {
  const startLine = firstLine ?? 1;
  return code.split('\n').map((text, index) => {
    const lineNumber = startLine + index;
    const markIndex = markedLines.indexOf(lineNumber);
    return { lineNumber, text, pinNumber: markIndex === -1 ? null : markIndex + 1 };
  });
}

export function withBlankContextLines(patch: string): string {
  return `${patch.replace(/\n+$/, '')}\n`.replace(/(?<=\n)(?=\r?\n)/g, ' ');
}

export interface TreeBranch<Node> {
  node: Node;
  children: TreeBranch<Node>[];
}

export function treeBranchesOf<Node extends { depth: number }>(nodes: readonly Node[]): TreeBranch<Node>[] {
  const roots: TreeBranch<Node>[] = [];
  const openBranches: TreeBranch<Node>[] = [];
  for (const node of nodes) {
    const branch: TreeBranch<Node> = { node, children: [] };
    openBranches.length = Math.min(openBranches.length, node.depth);
    (openBranches[node.depth - 1]?.children ?? roots).push(branch);
    openBranches[node.depth] = branch;
  }
  return roots;
}

export const FLOW_NODE_HEIGHT = 44;
const FLOW_ROW_GAP = 52;
const FLOW_LABEL_INSET = 5;
const FLOW_MAX_NODE_WIDTH_PERCENT = 46;
const FLOW_NODE_GAP_PERCENT = 4;

type FlowElement = Extract<DisplayElement, { type: 'flow' }>;
type FlowNode = FlowElement['nodes'][number];

interface FlowNodePlace {
  node: FlowNode;
  centerPercent: number;
  widthPercent: number;
  height: number;
  top: number;
}

interface FlowEdgePlace {
  fromPercent: number;
  fromTop: number;
  toPercent: number;
  toTop: number;
  label: string | undefined;
  isDashed: boolean;
}

interface FlowLayout {
  nodes: FlowNodePlace[];
  edges: FlowEdgePlace[];
  height: number;
}

export function flowLayoutOf(flow: FlowElement, labelHeights?: ReadonlyMap<string, number>): FlowLayout {
  const rankById = flowRanksOf(flow.nodes, flow.edges) ?? new Map<string, number>();
  const nodesByRank = new Map<number, FlowNode[]>();
  for (const node of flow.nodes) {
    const rank = rankById.get(node.id) ?? 0;
    nodesByRank.set(rank, [...(nodesByRank.get(rank) ?? []), node]);
  }
  const placeById = new Map<string, FlowNodePlace>();
  let top = 0;
  for (const [, rankNodes] of [...nodesByRank].sort(([leftRank], [rightRank]) => leftRank - rightRank)) {
    const height = Math.max(FLOW_NODE_HEIGHT, ...rankNodes.map((node) => (labelHeights?.get(node.id) ?? 0) + 2 * FLOW_LABEL_INSET));
    for (const [index, node] of rankNodes.entries()) {
      placeById.set(node.id, { node, centerPercent: ((index + 0.5) / rankNodes.length) * 100, widthPercent: Math.min(FLOW_MAX_NODE_WIDTH_PERCENT, 100 / rankNodes.length - FLOW_NODE_GAP_PERCENT), top, height });
    }
    top += height + FLOW_ROW_GAP;
  }
  const edges = flow.edges.flatMap((edge): FlowEdgePlace[] => {
    const from = placeById.get(edge.from);
    const to = placeById.get(edge.to);
    if (!from || !to) return [];
    return [{ fromPercent: from.centerPercent, fromTop: from.top + from.height, toPercent: to.centerPercent, toTop: to.top, label: edge.label, isDashed: edge.dashed === true }];
  });
  return {
    nodes: flow.nodes.flatMap((node) => placeById.get(node.id) ?? []),
    edges,
    height: top - FLOW_ROW_GAP,
  };
}

export interface PickedDisplayElement {
  selector: string;
  tag: string;
  textSnippet?: string;
}

type PickerPhase = 'idle' | 'picking' | 'picked' | 'delivering';

export interface PickerState {
  phase: PickerPhase;
  picked: PickedDisplayElement | null;
  note: string;
  error: string;
}

export const INITIAL_PICKER_STATE: PickerState = Object.freeze({
  phase: 'idle',
  picked: null,
  note: '',
  error: '',
});

export type PickerEvent =
  | { type: 'toggle' }
  | { type: 'armed' }
  | { type: 'cancel' }
  | { type: 'reset' }
  | { type: 'pick'; picked: PickedDisplayElement }
  | { type: 'set-note'; note: string }
  | { type: 'submit' }
  | { type: 'delivered' }
  | { type: 'failed'; error: string };

function togglePickerState(state: PickerState): PickerState {
  if (state.phase === 'delivering') return state;
  if (state.phase === 'picking') return INITIAL_PICKER_STATE;
  return { phase: 'picking', picked: null, note: '', error: '' };
}

function armedPickerState(state: PickerState): PickerState {
  return state.phase === 'picking' && state.error !== '' ? { ...state, error: '' } : state;
}

function failedPickerState(state: PickerState, error: string): PickerState {
  if (state.phase === 'picking') return { ...state, error };
  if (state.phase === 'delivering') return { ...state, phase: 'picked', error };
  return state;
}

export function reducePickerState(state: PickerState, event: PickerEvent): PickerState {
  switch (event.type) {
    case 'toggle':
      return togglePickerState(state);
    case 'armed':
      return armedPickerState(state);
    case 'cancel':
    case 'reset':
    case 'delivered':
      return INITIAL_PICKER_STATE;
    case 'pick':
      return state.phase === 'picking' ? { phase: 'picked', picked: event.picked, note: '', error: '' } : state;
    case 'set-note':
      return state.phase === 'picked' ? { ...state, note: event.note, error: '' } : state;
    case 'submit':
      return state.phase === 'picked' && state.picked !== null ? { ...state, phase: 'delivering', error: '' } : state;
    case 'failed':
      return failedPickerState(state, event.error);
  }
}

export function pickerBarKeyAction(key: string, shiftKey: boolean): 'cancel' | 'send' | null {
  if (key === 'Escape') return 'cancel';
  if (key === 'Enter' && !shiftKey) return 'send';
  return null;
}

type ReplyPhase = 'idle' | 'delivering' | 'delivered';

export interface DisplayReplyState {
  phase: ReplyPhase;
  error: string;
}

export const INITIAL_REPLY_STATE: DisplayReplyState = Object.freeze({
  phase: 'idle',
  error: '',
});

type DisplayReplyEvent =
  | { type: 'submit' }
  | { type: 'delivered' }
  | { type: 'failed'; error: string }
  | { type: 'reset' };

export function reduceReplyState(state: DisplayReplyState, event: DisplayReplyEvent): DisplayReplyState {
  switch (event.type) {
    case 'submit':
      return state.phase !== 'delivering' ? { phase: 'delivering', error: '' } : state;
    case 'delivered':
      return { phase: 'delivered', error: '' };
    case 'reset':
      return INITIAL_REPLY_STATE;
    case 'failed':
      return { phase: 'idle', error: event.error };
  }
}

export function displayHasInteractiveOptions(display: SessionDisplay | null): boolean {
  if (display === null) return false;
  return Object.values(display.elements).some((element) => element.type === 'choices' && !isStructuredChoicesElement(element));
}

export function choiceOptionForDigitKey(display: SessionDisplay | null, key: string): { index: number; label: string } | null {
  if (display === null || !/^[1-6]$/.test(key)) return null;
  const choiceIndex = Number(key);
  const choicesElement = Object.values(display.elements).find((element) => element.type === 'choices' && !isStructuredChoicesElement(element));
  if (choicesElement === undefined || choicesElement.type !== 'choices') return null;
  const option = choicesElement.options[choiceIndex - 1];
  if (option === undefined) return null;
  return { index: choiceIndex, label: option.label };
}
