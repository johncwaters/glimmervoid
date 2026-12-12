import { Box, BoxInput, Frame, Stroke, Wire, WHITEBOARD_LIMITS, dialParamsProblemOf, pointOfBox } from './whiteboard.ts';
import type { Board, BoardChange, Element, ElementInput, Op, OperatorOp, RestoreRun, WireEnd } from './whiteboard.ts';
import { isRecord } from '../coerce.ts';
import { BOX_SHAPES, SHAPE_TRAITS } from '../whiteboard-shapes.ts';
import { fittedBoxWidthOf, isAsideBox, laidOutBox, laidOutNearBox, layoutBoard } from '../whiteboard-layout-core.ts';
import type { PlacedBox } from '../whiteboard-layout-core.ts';
import type { BoardDiff, DiffBefore, ElementChange } from './control/whiteboard-messages.ts';
import { elementTableOf, isArrayIndexKey } from './whiteboard-element-table.ts';
import { appendElement, boardIndexOf, boxIdsDependedOnBy, copyOfElements, dropElement, storeElement } from '../whiteboard-board-index.ts';

type Author = { id: string; name: string; setsAsks?: boolean; setsPullRequests?: boolean };
type ApplyResult = { ok: true; board: Board; changes: BoardChange[]; diff: BoardDiff; before: DiffBefore } | { ok: false; error: string; opIndex: number };
type StagedOps = {
  ok: true;
  board: Board;
  changes: BoardChange[];
  diff: BoardDiff;
  before: DiffBefore;
  afterById: ReadonlyMap<string, Element | null>;
  places: RestoreRun[];
  reslottedFollowers: Element[];
  warnings: string[];
  commit: () => void;
} | { ok: false; error: string; opIndex: number };
type AlignOp = Extract<Op, { op: 'align' }>;
type OrderOp = Extract<Op, { op: 'order' }>;
type RestoreOp = Extract<OperatorOp, { op: 'restore' }>;
type PlacedOrder = { ids: string[]; firstRestoredIndex: number; endedRuns: RestoreRun[] };
type ElementOp = Exclude<Op, AlignOp | OrderOp>;
type OrderedKindIds = { kind: Element['kind']; ids: string[] };
type OpOutcome = { ok: true } | { ok: false; error: string };
type PinPositions = { laidOutBoxOf: (id: string) => PlacedBox | undefined; pinnedOffsetY: number };
type ElementLookup = (id: string) => Element | undefined;
type Draft = {
  base: Board;
  head: Board;
  afterById: Map<string, Element | null>;
  erasedIds: Set<string>;
  restoreRuns: RestoreRun[];
  overlayDependentIdsByBoxId: Map<string, Set<string>>;
  elementCount: number;
  strokeCount: number;
  basePinPositions: PinPositions | null;
};

const ELEMENT_SCHEMAS = Object.freeze({ box: BoxInput, frame: Frame, wire: Wire, stroke: Stroke });
const STORED_ELEMENT_SCHEMAS = Object.freeze({ box: Box, frame: Frame, wire: Wire, stroke: Stroke });
const OK: OpOutcome = { ok: true };
const DIFFED_BOARD_FIELDS = ['title', 'caption', 'legend', 'codeSessionId', 'link'] as const;
const OPERATOR_AUTHOR: Author = Object.freeze({ id: 'operator', name: 'operator' });
const CODEMAP_AUTHOR: Author = Object.freeze({ id: 'codemap', name: 'codemap' });
const CODEMAP_ID_PREFIXES = Object.freeze({ map: 'cm-', overlay: 'cmo-', steps: 'cms-' });
const CODEMAP_OWNED_REFUSAL = 'ids starting cm-, cmo- or cms- belong to codemap, which regenerates them; anyone may change place, step status on a cms- step, and the operator may add or remove one';
const NO_PLAN_STEPS = new Map<string, never>();
const ASK_REFUSAL = 'ask is set only by the whiteboard ask action';
const PULL_REQUEST_REFUSAL = 'pullRequest is set only by Glimmervoid for a pull request a Studio agent opened';
const PULL_REQUEST_CARD_REFUSAL = 'a pull request card is kept current by Glimmervoid, so only its place can change';
const PULL_REQUEST_CARD_ID_RE = /^pr-\d+-[0-9a-f]{8}$/;
const PULL_REQUEST_CARD_ID_REFUSAL = 'ids like pr-<number>-<8 hex> belong to pull request cards Glimmervoid places';

function isOperatorAuthor(author: Author): boolean {
  return author.id === OPERATOR_AUTHOR.id;
}

function canSetAsks(author: Author): boolean {
  return author.setsAsks === true || isOperatorAuthor(author);
}

function canSetPullRequests(author: Author): boolean {
  return author.setsPullRequests === true || isOperatorAuthor(author);
}

function isPullRequestCardFor(element: Element | undefined, author: Author): boolean {
  return element?.kind === 'box' && element.pullRequest !== null && !canSetPullRequests(author);
}

function isCodemapOwnedId(id: string): boolean {
  return Object.values(CODEMAP_ID_PREFIXES).some((prefix) => id.startsWith(prefix));
}

function isOwnedByCodemapFor(id: string, author: Author): boolean {
  return isCodemapOwnedId(id) && author.id !== CODEMAP_AUTHOR.id;
}

function isOpenToEveryone(id: string, fields: Record<string, unknown>): boolean {
  return Object.entries(fields).every(([field, value]) => field === 'place' || (field === 'step' && id.startsWith(CODEMAP_ID_PREFIXES.steps) && isRecord(value) && Object.keys(value).every((stepField) => stepField === 'status')));
}

function authoredNote(element: Element, previous: Element | undefined, author: Author): Element {
  if (element.kind !== 'box' || element.shape !== 'note') return element;
  if (!isOperatorAuthor(author)) return { ...element, author: author.name.slice(0, WHITEBOARD_LIMITS.title) || null };
  const storedAuthor = previous?.kind === 'box' ? previous.author : null;
  return { ...element, author: element.author ?? storedAuthor ?? OPERATOR_AUTHOR.name };
}

function noteBoxTextOf(text: string): { title: string; lines: string[] } {
  const words = text.trim().split(/\s+/);
  const wrapped: string[] = [];
  for (const word of words) {
    const lineLimit = wrapped.length <= 1 ? WHITEBOARD_LIMITS.title : WHITEBOARD_LIMITS.line;
    const current = wrapped.at(-1);
    if (current !== undefined && current.length + 1 + word.length <= lineLimit) {
      wrapped[wrapped.length - 1] = `${current} ${word}`;
      continue;
    }
    let restOfWord = word;
    while (restOfWord.length > 0) {
      const pieceLimit = wrapped.length === 0 ? WHITEBOARD_LIMITS.title : WHITEBOARD_LIMITS.line;
      wrapped.push(restOfWord.slice(0, pieceLimit));
      restOfWord = restOfWord.slice(pieceLimit);
    }
  }
  const [title = '', ...lines] = wrapped;
  return { title, lines: lines.slice(0, WHITEBOARD_LIMITS.linesPerBox) };
}

function refuse(error: string): OpOutcome {
  return { ok: false, error };
}

function elementOf(draft: Draft, id: string): Element | undefined {
  if (draft.afterById.has(id)) return draft.afterById.get(id) ?? undefined;
  return draft.base.elements.get(id);
}

function writeElement(draft: Draft, element: Element): void {
  if (draft.afterById.get(element.id) === null) draft.afterById.delete(element.id);
  draft.afterById.set(element.id, element);
  for (const boxId of boxIdsDependedOnBy(element)) {
    const dependentIds = draft.overlayDependentIdsByBoxId.get(boxId) ?? new Set<string>();
    dependentIds.add(element.id);
    draft.overlayDependentIdsByBoxId.set(boxId, dependentIds);
  }
}

function eraseElement(draft: Draft, id: string): void {
  if (elementOf(draft, id)?.kind === 'stroke') draft.strokeCount -= 1;
  draft.afterById.set(id, null);
  draft.erasedIds.add(id);
  draft.elementCount -= 1;
}

function isBox(draft: Draft, id: string): boolean {
  return elementOf(draft, id)?.kind === 'box';
}

function currentDependentsOf(draft: Draft, boxId: string): Element[] {
  const candidateIds = new Set([...boardIndexOf(draft.base.elements).dependentIdsByBoxId.get(boxId) ?? [], ...draft.overlayDependentIdsByBoxId.get(boxId) ?? []]);
  return [...candidateIds].flatMap((dependentId) => {
    const element = elementOf(draft, dependentId);
    return element && boxIdsDependedOnBy(element).includes(boxId) ? [element] : [];
  });
}

function checkReferences(draft: Draft, element: Element): OpOutcome {
  if (element.kind === 'box') return checkBoxReferences(element);
  if (element.kind === 'wire') {
    if (typeof element.from === 'string' && !isBox(draft, element.from)) return refuse(`wire ${element.id} starts at ${element.from}, which is not a box`);
    if (typeof element.to === 'string' && !isBox(draft, element.to)) return refuse(`wire ${element.id} ends at ${element.to}, which is not a box`);
    return OK;
  }
  if (element.kind !== 'frame') return OK;
  const strangerId = element.contains.find((id) => !isBox(draft, id));
  if (strangerId) return refuse(`frame ${element.id} contains ${strangerId}, which is not a box`);
  return checkStackMembership(draft, element);
}

function checkStackMembership(draft: Draft, frame: Frame): OpOutcome {
  if (!frame.collapsed) return OK;
  for (const boxId of frame.contains) {
    const otherStack = currentDependentsOf(draft, boxId).find((dependent) => dependent.kind === 'frame' && dependent.collapsed && dependent.id !== frame.id);
    if (otherStack) return refuse(`frame ${frame.id} stacks ${boxId}, which is already in stack ${otherStack.id}`);
  }
  return OK;
}

function checkBoxReferences(box: Box): OpOutcome {
  if (box.change === 'relabeled' && !box.was) return refuse(`box ${box.id} is relabeled, so give its old title in was`);
  const dialProblem = dialParamsProblemOf(box);
  if (dialProblem) return refuse(dialProblem);
  return OK;
}

function drawnRectOf(draft: Draft, targetId: string): PlacedBox | null {
  const target = elementOf(draft, targetId);
  if (target?.kind !== 'box') return null;
  const point = pointOfBox(target);
  if (point) return laidOutBox(NO_PLAN_STEPS, target, point);
  const laidOut = draft.basePinPositions?.laidOutBoxOf(targetId);
  if (!laidOut) return null;
  return { ...laidOut, y: laidOut.y - (draft.basePinPositions?.pinnedOffsetY ?? 0) };
}

function placedAtNear(draft: Draft, element: ElementInput): { ok: true; element: Element } | { ok: false; error: string } {
  if (element.kind !== 'box') return { ok: true, element };
  const { place, ...box } = element;
  if (typeof place !== 'object' || !('near' in place)) return { ok: true, element: { ...box, place } };
  const { near } = place;
  if (near.of === box.id) return { ok: false, error: `box ${box.id} cannot sit near itself` };
  const target = elementOf(draft, near.of);
  if (target?.kind !== 'box') return { ok: false, error: `box ${box.id} sits near ${near.of}, which is not a box` };
  if (isAsideBox(target)) return { ok: false, error: `box ${box.id} sits near ${near.of}, which is aside, so give ${near.of} a point first` };
  const targetRect = drawnRectOf(draft, near.of);
  if (!targetRect) return { ok: false, error: `box ${box.id} sits near ${near.of}, which has no drawn place yet, so give ${near.of} a point first` };
  const placed = laidOutNearBox(NO_PLAN_STEPS, box, near, targetRect);
  return { ok: true, element: { ...box, place: { at: { x: placed.x, y: placed.y } } } };
}

function withFittedWidth(element: ElementInput): ElementInput {
  if (element.kind !== 'box' || element.width !== null) return element;
  return { ...element, width: fittedBoxWidthOf(element) };
}

function addElement(draft: Draft, element: ElementInput, author: Author): OpOutcome {
  if (elementOf(draft, element.id)) return refuse(`an element with id ${element.id} already exists`);
  if (draft.elementCount >= WHITEBOARD_LIMITS.elements) return refuse(`a board holds at most ${WHITEBOARD_LIMITS.elements} elements`);
  if (element.kind === 'stroke' && !isOperatorAuthor(author)) return refuse('only the operator draws strokes; an agent may read or remove one');
  if (isOwnedByCodemapFor(element.id, author) && !isOperatorAuthor(author)) return refuse(CODEMAP_OWNED_REFUSAL);
  if (element.kind === 'stroke' && draft.strokeCount >= WHITEBOARD_LIMITS.strokes) return refuse(`a board holds at most ${WHITEBOARD_LIMITS.strokes} strokes`);
  if (element.kind === 'box' && element.ask !== null && !canSetAsks(author)) return refuse(ASK_REFUSAL);
  if (element.kind === 'box' && element.pullRequest !== null && !canSetPullRequests(author)) return refuse(PULL_REQUEST_REFUSAL);
  if (PULL_REQUEST_CARD_ID_RE.test(element.id) && !canSetPullRequests(author)) return refuse(PULL_REQUEST_CARD_ID_REFUSAL);
  const placed = placedAtNear(draft, isOperatorAuthor(author) ? element : withFittedWidth(element));
  if (!placed.ok) return placed;
  const stored = authoredNote(placed.element, undefined, author);
  const references = checkReferences(draft, stored);
  if (!references.ok) return references;
  writeElement(draft, stored);
  draft.elementCount += 1;
  if (stored.kind === 'stroke') draft.strokeCount += 1;
  return OK;
}

function withStepMerged(existing: Element, fields: Record<string, unknown>): Record<string, unknown> {
  if (existing.kind !== 'box' || existing.step === null || !isRecord(fields.step)) return fields;
  return { ...fields, step: { ...existing.step, ...fields.step } };
}

function isBoxShape(value: unknown): value is Box['shape'] {
  return BOX_SHAPES.some((shape) => shape === value);
}

function existingFieldsKeptBy(existing: Element, fields: Record<string, unknown>): Element {
  if (existing.kind !== 'box' || fields.shape === existing.shape || !isBoxShape(fields.shape)) return existing;
  const traits = SHAPE_TRAITS[fields.shape];
  return {
    ...existing,
    borderless: null,
    lines: traits.holdsLines ? existing.lines : [],
    media: traits.holdsMedia ? existing.media : null,
    params: traits.holdsMedia ? existing.params : {},
    tone: traits.takesTone ? existing.tone : null,
    device: traits.needsDevice ? existing.device : null,
    fit: traits.needsDevice ? existing.fit : 'fill',
    author: fields.shape === 'note' ? existing.author : null,
    ask: fields.shape === 'note' ? existing.ask : null,
  };
}

function setFields(draft: Draft, id: string, rawFields: Record<string, unknown>, author: Author): OpOutcome {
  const existing = elementOf(draft, id);
  if (!existing) return refuse(`no element has id ${id}`);
  if (isOwnedByCodemapFor(id, author) && !isOpenToEveryone(id, rawFields)) return refuse(CODEMAP_OWNED_REFUSAL);
  const fields = withStepMerged(existing, rawFields);
  if ('kind' in fields || 'id' in fields) return refuse('set cannot change an element kind or id; remove it and add a new one');
  if ('ask' in fields && !canSetAsks(author)) return refuse(ASK_REFUSAL);
  if ('pullRequest' in fields && !canSetPullRequests(author)) return refuse(PULL_REQUEST_REFUSAL);
  if (isPullRequestCardFor(existing, author) && Object.keys(fields).some((field) => field !== 'place')) return refuse(PULL_REQUEST_CARD_REFUSAL);
  if (existing.kind === 'stroke' && !isOperatorAuthor(author)) return refuse('only the operator changes strokes; an agent may read or remove one');
  const parsed = ELEMENT_SCHEMAS[existing.kind].safeParse({ ...existingFieldsKeptBy(existing, fields), ...fields });
  if (!parsed.success) return refuse(`${id}: ${parsed.error.issues[0]?.message ?? 'invalid fields'}`);
  const placed = placedAtNear(draft, parsed.data);
  if (!placed.ok) return placed;
  const stored = authoredNote(placed.element, existing, author);
  const references = checkReferences(draft, stored);
  if (!references.ok) return references;
  writeElement(draft, stored);
  return OK;
}

function removeElement(draft: Draft, id: string, author: Author): OpOutcome {
  const existing = elementOf(draft, id);
  if (!existing) return refuse(`no element has id ${id}`);
  if (isOwnedByCodemapFor(id, author) && !isOperatorAuthor(author)) return refuse(CODEMAP_OWNED_REFUSAL);
  if (isPullRequestCardFor(existing, author)) return refuse(PULL_REQUEST_CARD_REFUSAL);
  eraseElement(draft, id);
  if (existing.kind !== 'box') return OK;
  for (const dependent of currentDependentsOf(draft, id)) removeDependent(draft, dependent, id);
  return OK;
}

function pinPositionsOf(board: Board): PinPositions {
  const layout = layoutBoard(board);
  const laidOutBoxById = new Map(layout.elements.flatMap((element) => (element.kind === 'box' ? [[element.id, element] as const] : [])));
  return { laidOutBoxOf: (id) => laidOutBoxById.get(id), pinnedOffsetY: layout.pinnedOffsetY };
}

function removeDependent(draft: Draft, element: Element, removedBoxId: string): void {
  if (element.kind === 'wire' && (element.from === removedBoxId || element.to === removedBoxId)) {
    eraseElement(draft, element.id);
    return;
  }
  if (element.kind !== 'frame') return;
  const contains = element.contains.filter((id) => id !== removedBoxId);
  if (contains.length === 0) {
    eraseElement(draft, element.id);
    return;
  }
  writeElement(draft, { ...element, contains });
}

function alignedSetOpsOf(draft: Draft, align: AlignOp): { ok: true; ops: ElementOp[] } | { ok: false; error: string } {
  const rects: PlacedBox[] = [];
  for (const id of align.ids) {
    const element = elementOf(draft, id);
    const rect = element?.kind === 'box' && pointOfBox(element) ? drawnRectOf(draft, id) : null;
    if (!rect) return { ok: false, error: `align names ${id}, which is not a placed box` };
    rects.push(rect);
  }
  if (align.as === 'row') {
    const top = Math.min(...rects.map((rect) => rect.y));
    const height = Math.min(WHITEBOARD_LIMITS.boxHeightMax, Math.ceil(Math.max(...rects.map((rect) => rect.height))));
    return { ok: true, ops: rects.map((rect) => ({ op: 'set', id: rect.id, fields: { place: { at: { x: rect.x, y: top } }, height } })) };
  }
  const left = Math.min(...rects.map((rect) => rect.x));
  const width = Math.min(WHITEBOARD_LIMITS.boxWidthMax, Math.max(WHITEBOARD_LIMITS.boxWidthMin, Math.ceil(Math.max(...rects.map((rect) => rect.width)))));
  return { ok: true, ops: rects.map((rect) => ({ op: 'set', id: rect.id, fields: { place: { at: { x: left, y: rect.y } }, width } })) };
}

function currentIdsOfKind(draft: Draft, kind: Element['kind']): string[] {
  const restackedIds = new Set([...draft.afterById.keys()].filter((id) => draft.erasedIds.has(id) || !draft.base.elements.has(id)));
  const keptIds = [...draft.base.elements.valuesOfKind(kind)].flatMap((element) => (restackedIds.has(element.id) ? [] : [element.id]));
  const appendedIds = [...restackedIds].filter((id) => draft.afterById.get(id)?.kind === kind);
  return [...keptIds, ...appendedIds].filter((id) => !isArrayIndexKey(id) && elementOf(draft, id) !== undefined);
}

function steppedIds(ids: readonly string[], movingIds: ReadonlySet<string>): string[] {
  const stepped = [...ids];
  for (let index = stepped.length - 2; index >= 0; index -= 1) {
    const current = stepped[index];
    const next = stepped[index + 1];
    if (current === undefined || next === undefined || !movingIds.has(current) || movingIds.has(next)) continue;
    stepped[index] = next;
    stepped[index + 1] = current;
  }
  return stepped;
}

function restackedIdsOf(ids: readonly string[], movingIds: readonly string[], to: OrderOp['to']): string[] {
  const movingIdSet = new Set(movingIds);
  const staying = ids.filter((id) => !movingIdSet.has(id));
  switch (to) {
    case 'front': return [...staying, ...movingIds];
    case 'back': return [...movingIds, ...staying];
    case 'forward': return steppedIds(ids, movingIdSet);
    case 'backward': return steppedIds([...ids].reverse(), movingIdSet).reverse();
  }
}

function restackedSpanOf(ids: readonly string[], movingIds: readonly string[], to: OrderOp['to']): string[] {
  const restacked = restackedIdsOf(ids, movingIds, to);
  const firstMovedIndex = restacked.findIndex((id, index) => ids[index] !== id);
  return firstMovedIndex === -1 ? [] : restacked.slice(firstMovedIndex);
}

function orderedKindIdsOf(draft: Draft, order: OrderOp): { ok: true; restacks: OrderedKindIds[]; scannedCount: number } | { ok: false; error: string } {
  const movingIdsByKind = new Map<Element['kind'], string[]>();
  for (const id of new Set(order.ids)) {
    const element = elementOf(draft, id);
    if (!element) return { ok: false, error: `order names ${id}, which is not on the board` };
    if (isArrayIndexKey(id)) return { ok: false, error: `order names ${id}, an id of only digits, which always draws first among its kind and cannot be restacked` };
    movingIdsByKind.set(element.kind, [...(movingIdsByKind.get(element.kind) ?? []), id]);
  }
  let scannedCount = 0;
  const restacks = [...movingIdsByKind].flatMap(([kind, movingIds]) => {
    const ids = currentIdsOfKind(draft, kind);
    scannedCount += ids.length;
    const span = restackedSpanOf(ids, movingIds, order.to);
    return span.length === 0 ? [] : [{ kind, ids: span }];
  });
  return { ok: true, restacks, scannedCount };
}

function restackElements(draft: Draft, restacks: readonly OrderedKindIds[]): string[] {
  const restackedIds = restacks.flatMap((restack) => restack.ids);
  reslotElements(draft, restackedIds);
  return restackedIds;
}

function reslotElements(draft: Draft, ids: readonly string[]): void {
  for (const id of ids) {
    const element = elementOf(draft, id);
    if (!element) continue;
    draft.afterById.delete(id);
    draft.afterById.set(id, element);
    if (draft.base.elements.has(id)) draft.erasedIds.add(id);
  }
}

function restoreProblemOf(draft: Draft, restore: RestoreOp, author: Author): string | null {
  if (!isOperatorAuthor(author)) return 'restore is sent only by the operator undo';
  for (const id of restore.runs.flatMap((run) => run.ids)) {
    if (isArrayIndexKey(id)) return `restore names ${id}, an id of only digits, which always draws first among its kind and cannot be put back in place`;
    if (!elementOf(draft, id)) return `restore names ${id}, which is not on the board`;
  }
  const runs = [...draft.restoreRuns, ...restore.runs];
  const restoredIds = new Set<string>();
  for (const id of runs.flatMap((run) => run.ids)) {
    if (restoredIds.has(id)) return `restore names ${id} in two runs`;
    restoredIds.add(id);
  }
  const anchoredInRun = runs.find((run) => run.after !== null && restoredIds.has(run.after));
  return anchoredInRun ? `restore puts a run after ${anchoredInRun.after}, which is itself restored` : null;
}

function reslottedIdsOf(draft: Draft, restore: RestoreOp): string[] {
  return restore.runs.flatMap((run) => run.ids).filter((id) => draft.base.elements.has(id) && !draft.erasedIds.has(id));
}

function placedOrderOf(draft: Draft, diff: BoardDiff): PlacedOrder {
  const movedToEndIds = Object.entries(diff.elements).flatMap(([id, change]) => (change[0] === 'put' && !isArrayIndexKey(id) ? [id] : []));
  const isListedInPlace = (id: string) => !isArrayIndexKey(id) && diff.elements[id]?.[0] !== 'put' && diff.elements[id]?.[0] !== 'remove';
  const listedIds = [...[...draft.base.elements.keys()].filter(isListedInPlace), ...movedToEndIds];
  const listedIdSet = new Set(listedIds);
  const runs = draft.restoreRuns.map((run) => ({ after: run.after, ids: run.ids.filter((id) => listedIdSet.has(id)) })).filter((run) => run.ids.length > 0);
  const restoredIds = new Set(runs.flatMap((run) => run.ids));
  const runsByAnchor = new Map<string | null, RestoreRun[]>();
  for (const run of runs) runsByAnchor.set(run.after, [...(runsByAnchor.get(run.after) ?? []), run]);
  const placed: PlacedOrder = { ids: [], firstRestoredIndex: -1, endedRuns: [] };
  const placeRunsAfter = (anchor: string | null) => {
    const anchoredRuns = runsByAnchor.get(anchor) ?? [];
    runsByAnchor.delete(anchor);
    if (anchoredRuns.length > 0 && placed.firstRestoredIndex === -1) placed.firstRestoredIndex = placed.ids.length;
    for (const run of anchoredRuns) placed.ids.push(...run.ids);
  };
  placeRunsAfter(null);
  for (const id of listedIds) {
    if (restoredIds.has(id)) continue;
    placed.ids.push(id);
    placeRunsAfter(id);
  }
  placed.endedRuns = [...runsByAnchor.values()].flat();
  for (const run of placed.endedRuns) placeRunsAfter(run.after);
  return placed;
}

function describeOrder(order: OrderOp, after: ElementLookup): string {
  const names = order.ids.slice(0, 3).map((id) => nameOf(after, id)).join(', ');
  const more = order.ids.length > 3 ? ` and ${order.ids.length - 3} more` : '';
  const placeByTo: Record<OrderOp['to'], string> = { front: 'to the front', back: 'to the back', forward: 'forward', backward: 'backward' };
  return `moved ${names}${more} ${placeByTo[order.to]}`;
}

function applyOne(draft: Draft, op: ElementOp, author: Author): OpOutcome {
  switch (op.op) {
    case 'add': return addElement(draft, op.element, author);
    case 'set': return setFields(draft, op.id, op.fields, author);
    case 'remove': return removeElement(draft, op.id, author);
    case 'board':
      if (op.title !== undefined) draft.head.title = op.title;
      if (op.caption !== undefined) draft.head.caption = op.caption;
      if (op.legend !== undefined) draft.head.legend = op.legend;
      if (op.codeSessionId !== undefined) draft.head.codeSessionId = op.codeSessionId;
      if (op.link !== undefined) draft.head.link = op.link;
      return OK;
  }
}

function stageOps(board: Board, ops: readonly OperatorOp[], author: Author, nowMs: number, basePinPositions: PinPositions | null): StagedOps {
  const draft: Draft = {
    base: board, head: { ...board }, afterById: new Map(), erasedIds: new Set(), restoreRuns: [], overlayDependentIdsByBoxId: new Map(),
    elementCount: boardIndexOf(board.elements).elementCount, strokeCount: boardIndexOf(board.elements).strokeCount, basePinPositions,
  };
  const lookup: ElementLookup = (id) => elementOf(draft, id);
  const version = board.version + 1;
  const changes: BoardChange[] = [];
  let orderScannedCount = 0;
  for (const [opIndex, op] of ops.entries()) {
    if (op.op === 'order') {
      const ordered = orderedKindIdsOf(draft, op);
      if (!ordered.ok) return { ok: false, error: `op ${opIndex + 1}: ${ordered.error}`, opIndex };
      orderScannedCount += ordered.scannedCount;
      const restackedCount = ordered.restacks.reduce((total, restack) => total + restack.ids.length, 0);
      if (orderScannedCount > WHITEBOARD_LIMITS.elements) return { ok: false, error: `op ${opIndex + 1}: the put's order ops look through more than ${WHITEBOARD_LIMITS.elements} elements, so send them in separate puts`, opIndex };
      if (changes.length + restackedCount > WHITEBOARD_LIMITS.opsPerPut) return { ok: false, error: `op ${opIndex + 1}: the put restacks more than ${WHITEBOARD_LIMITS.opsPerPut} elements, so send the order ops in separate puts or move fewer elements past more neighbors`, opIndex };
      const restackedIds = restackElements(draft, ordered.restacks);
      const summary = `${author.name} ${describeOrder(op, lookup)}`;
      changes.push(...restackedIds.map((elementId) => ({ version, author: author.id, elementId, summary })));
      continue;
    }
    if (op.op === 'restore') {
      const problem = restoreProblemOf(draft, op, author);
      if (problem) return { ok: false, error: `op ${opIndex + 1}: ${problem}`, opIndex };
      const reslottedIds = reslottedIdsOf(draft, op);
      if (changes.length + reslottedIds.length > WHITEBOARD_LIMITS.opsPerPut) return { ok: false, error: `op ${opIndex + 1}: the put changes more than ${WHITEBOARD_LIMITS.opsPerPut} elements once its restore op is counted element by element`, opIndex };
      draft.restoreRuns.push(...op.runs);
      reslotElements(draft, reslottedIds);
      const summary = `${author.name} put ${reslottedIds.slice(0, 3).map((id) => nameOf(lookup, id)).join(', ')}${reslottedIds.length > 3 ? ` and ${reslottedIds.length - 3} more` : ''} back in place`;
      changes.push(...reslottedIds.map((elementId) => ({ version, author: author.id, elementId, summary })));
      continue;
    }
    const expanded = op.op === 'align' ? alignedSetOpsOf(draft, op) : { ok: true as const, ops: [op] };
    if (!expanded.ok) return { ok: false, error: `op ${opIndex + 1}: ${expanded.error}`, opIndex };
    if (changes.length + expanded.ops.length > WHITEBOARD_LIMITS.opsPerPut) return { ok: false, error: `op ${opIndex + 1}: the put changes more than ${WHITEBOARD_LIMITS.opsPerPut} elements once its align ops are counted box by box`, opIndex };
    for (const elementOp of expanded.ops) {
      const elementId = changedElementId(elementOp);
      const previous = elementId === null ? undefined : elementOf(draft, elementId);
      const outcome = applyOne(draft, elementOp, author);
      if (!outcome.ok) return { ok: false, error: `op ${opIndex + 1}: ${outcome.error}`, opIndex };
      changes.push({ version, author: author.id, elementId, summary: `${author.name} ${describeOp(elementOp, previous, lookup)}` });
    }
  }
  const diff = diffOf(draft);
  const before = beforeOf(board, diff);
  const elements = board.elements;
  const movedIds = new Set(Object.entries(diff.elements).flatMap(([id, change]) => (change[0] === 'remove' || (change[0] === 'put' && elements.has(id)) ? [id] : [])));
  const places = movedIds.size === 0 ? [] : elements.placesOf(movedIds);
  const placedOrder = draft.restoreRuns.length === 0 ? null : placedOrderOf(draft, diff);
  const reslottedFollowers = placedOrder === null || placedOrder.firstRestoredIndex === -1 ? [] : placedOrder.ids.slice(placedOrder.firstRestoredIndex).flatMap((id) => elementOf(draft, id) ?? []);
  const warnings = (placedOrder?.endedRuns ?? []).map((run) => `restore puts ${run.ids.join(', ')} after ${run.after}, which is no longer on the board, so they went to the end`);
  const commit = (): void => {
    for (const [id, change] of Object.entries(diff.elements)) {
      const element = draft.afterById.get(id);
      if (change[0] === 'remove' || !element) {
        dropElement(elements, id);
        continue;
      }
      if (change[0] === 'put') {
        appendElement(elements, element);
        continue;
      }
      storeElement(elements, element);
    }
    if (placedOrder) elements.arrangeInOrder(placedOrder.ids);
  };
  return { ok: true, board: { ...draft.head, elements, version, updatedAt: nowMs }, changes, diff, before, afterById: draft.afterById, places, reslottedFollowers, warnings, commit };
}

function nearTargetIdOfPlace(place: unknown): string | null {
  if (!isRecord(place) || !isRecord(place.near)) return null;
  return typeof place.near.of === 'string' ? place.near.of : null;
}

function nearTargetIdOf(op: OperatorOp): string | null {
  if (op.op === 'add') return op.element.kind === 'box' ? nearTargetIdOfPlace(op.element.place) : null;
  return op.op === 'set' ? nearTargetIdOfPlace(op.fields.place) : null;
}

function unplacedNearTargetIdsOf(board: Board, ops: readonly OperatorOp[]): string[] {
  return ops.flatMap((op) => {
    const targetId = nearTargetIdOf(op);
    const target = targetId === null ? undefined : board.elements.get(targetId);
    return targetId !== null && target?.kind === 'box' && target.place === 'plan' ? [targetId] : [];
  });
}

function applyOps(board: Board, ops: readonly Op[], author: Author, nowMs: number): ApplyResult {
  const isPinNeeded = unplacedNearTargetIdsOf(board, ops).length > 0;
  const basePinPositions = isPinNeeded ? pinPositionsOf(board) : null;
  const staged = stageOps({ ...board, elements: copyOfElements(board.elements) }, ops, author, nowMs, basePinPositions);
  if (!staged.ok) return staged;
  staged.commit();
  return { ok: true, board: staged.board, changes: staged.changes, diff: staged.diff, before: staged.before };
}

function isSameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function hasSameFieldNames(left: Element, right: Element): boolean {
  const leftNames = Object.keys(left);
  const rightNames = new Set(Object.keys(right));
  return leftNames.length === rightNames.size && leftNames.every((name) => rightNames.has(name));
}

function isBoxShapeChange(previous: Element, element: Element): boolean {
  return previous.kind === 'box' && element.kind === 'box' && previous.shape !== element.shape;
}

function changeOf(previous: Element, element: Element): ElementChange | null {
  if (previous.kind !== element.kind || (!hasSameFieldNames(previous, element) && !isBoxShapeChange(previous, element))) return ['put', element];
  const previousFields: Record<string, unknown> = { ...previous };
  const changedFields = Object.fromEntries(Object.entries(element).filter(([name, value]) => !isSameValue(previousFields[name], value)));
  return Object.keys(changedFields).length === 0 ? null : ['patch', changedFields];
}

function diffOf(draft: Draft): BoardDiff {
  const elements: Record<string, ElementChange> = {};
  for (const [id, element] of draft.afterById) {
    const previous = draft.base.elements.get(id);
    if (!element) {
      if (previous) elements[id] = ['remove'];
      continue;
    }
    if (!previous || draft.erasedIds.has(id)) {
      elements[id] = ['put', element];
      continue;
    }
    if (previous === element) continue;
    const change = changeOf(previous, element);
    if (change) elements[id] = change;
  }
  const before = draft.base;
  const after = draft.head;
  const fields = Object.fromEntries(DIFFED_BOARD_FIELDS.filter((name) => !isSameValue(before[name], after[name])).map((name) => [name, after[name]]));
  return { fields, elements };
}

function appliedChangeOf(existing: Element | undefined, id: string, change: ElementChange): Element | null {
  if (change[0] === 'put') return change[1].id === id ? change[1] : null;
  if (change[0] === 'remove' || !existing) return null;
  const parsed = STORED_ELEMENT_SCHEMAS[existing.kind].safeParse({ ...existingFieldsKeptBy(existing, change[1]), ...change[1] });
  return parsed.success && parsed.data.id === id ? parsed.data : null;
}

function beforeOf(board: Board, diff: BoardDiff): DiffBefore {
  return {
    fields: {
      ...('title' in diff.fields ? { title: board.title } : {}),
      ...('caption' in diff.fields ? { caption: board.caption } : {}),
      ...('legend' in diff.fields ? { legend: board.legend } : {}),
      ...('codeSessionId' in diff.fields ? { codeSessionId: board.codeSessionId } : {}),
      ...('link' in diff.fields ? { link: board.link } : {}),
    },
    elements: Object.fromEntries(idsInBoardOrder(board, diff).map((id) => [id, board.elements.get(id) ?? null])),
  };
}

function idsInBoardOrder(board: Board, diff: BoardDiff): string[] {
  const changedIds = Object.keys(diff.elements);
  const hasReslot = Object.entries(diff.elements).some(([id, change]) => change[0] === 'put' && board.elements.has(id));
  if (!hasReslot) return changedIds;
  const changedIdSet = new Set(changedIds);
  const existingIds = [...board.elements.keys()].filter((id) => changedIdSet.has(id));
  const existingIdSet = new Set(existingIds);
  return [...existingIds, ...changedIds.filter((id) => !existingIdSet.has(id))];
}

function applyBoardDiff(board: Board, diff: BoardDiff, version: number, updatedAt: number): Board | null {
  const elements = copyOfElements(board.elements);
  for (const [id, change] of Object.entries(diff.elements)) {
    const existing = elements.get(id);
    if (change[0] === 'remove') {
      if (!existing) return null;
      dropElement(elements, id);
      continue;
    }
    const element = appliedChangeOf(existing, id, change);
    if (!element) return null;
    if (change[0] === 'put') {
      appendElement(elements, element);
      continue;
    }
    storeElement(elements, element);
  }
  if (elements.size > WHITEBOARD_LIMITS.elements) return null;
  return { ...board, ...diff.fields, elements, version, updatedAt };
}

function changedElementId(op: ElementOp): string | null {
  if (op.op === 'add') return op.element.id;
  if (op.op === 'set' || op.op === 'remove') return op.id;
  return null;
}

function endNameOf(after: ElementLookup, end: WireEnd): string {
  return typeof end === 'string' ? nameOf(after, end) : `(${end.x}, ${end.y})`;
}

function nameOf(after: ElementLookup, id: string, element: Element | undefined = after(id)): string {
  if (!element) return id;
  if (element.kind === 'box' || element.kind === 'frame') return `"${element.title || id}"`;
  if (element.kind === 'wire') return `wire ${endNameOf(after, element.from)} to ${endNameOf(after, element.to)}`;
  return `${element.kind} ${id}`;
}

function describeStepChange(name: string, before: Box['step'], after: Box['step']): string {
  if (after === null) return `made ${name} no longer a plan step`;
  if (before === null) return `made ${name} a plan step`;
  return `marked ${name} ${after.status}`;
}

function describeSet(op: Extract<Op, { op: 'set' }>, previous: Element | undefined, after: ElementLookup): string {
  const fieldNames = Object.keys(op.fields);
  const afterElement = after(op.id);
  if (fieldNames.length === 1 && fieldNames[0] === 'place') return `moved ${nameOf(after, op.id)}`;
  if (fieldNames.length === 1 && fieldNames[0] === 'step' && previous?.kind === 'box' && afterElement?.kind === 'box') return describeStepChange(nameOf(after, op.id), previous.step, afterElement.step);
  if (previous?.kind === 'box' && afterElement?.kind === 'box' && fieldNames.length === 1 && fieldNames[0] === 'title') {
    return `renamed "${previous.title}" to "${afterElement.title}"`;
  }
  if (fieldNames.length === 1 && fieldNames[0] === 'media' && previous?.kind === 'box' && afterElement?.kind === 'box' && previous.media?.kind === 'doc' && afterElement.media?.kind === 'doc') {
    return `edited the document in ${nameOf(after, op.id)} (read it with whiteboard doc)`;
  }
  if (fieldNames.length === 1 && fieldNames[0] === 'media' && previous?.kind === 'box' && afterElement?.kind === 'box' && previous.media?.kind === 'sheet' && afterElement.media?.kind === 'sheet') {
    return `edited the sheet in ${nameOf(after, op.id)} (read it with whiteboard doc)`;
  }
  return `changed ${fieldNames.join(', ')} of ${nameOf(after, op.id)}`;
}

function describeBoardOp(op: Extract<Op, { op: 'board' }>): string {
  if (op.title !== undefined) return `renamed the board to "${op.title}"`;
  if (op.caption !== undefined) return 'changed the caption';
  if (op.codeSessionId !== undefined) return op.codeSessionId === null ? 'cleared the code session' : `set the code session to ${op.codeSessionId}`;
  if (op.link !== undefined) return op.link === null ? 'unlinked the board from its folder' : `linked the board to ${op.link}`;
  return 'set the legend';
}

function describeOp(op: ElementOp, previous: Element | undefined, after: ElementLookup): string {
  switch (op.op) {
    case 'add': {
      const element = op.element;
      if (element.kind === 'box' && element.shape === 'note') return `added note ${nameOf(after, element.id)}`;
      return `added ${element.kind} ${nameOf(after, element.id)}`;
    }
    case 'set': return describeSet(op, previous, after);
    case 'remove': return `removed ${previous?.kind ?? 'element'} ${nameOf(after, op.id, previous)}`;
    case 'board': return describeBoardOp(op);
  }
}

function createBoard({ id, title, nowMs, codeSessionId = null, project = null }: { id: string; title: string; nowMs: number; codeSessionId?: string | null; project?: string | null }): Board {
  return {
    id, title, version: 0, caption: null,
    legend: [],
    codeSessionId,
    link: null,
    project,
    elements: elementTableOf(),
    createdAt: nowMs,
    updatedAt: nowMs,
    archivedAt: null,
  };
}

export { CODEMAP_AUTHOR, CODEMAP_ID_PREFIXES, OPERATOR_AUTHOR, applyBoardDiff, isCodemapOwnedId, applyOps, createBoard, noteBoxTextOf, stageOps, unplacedNearTargetIdsOf };
export type { ApplyResult, Author, PinPositions, StagedOps };
