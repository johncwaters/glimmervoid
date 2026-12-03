import { BOX_CHANGES, BOX_ROLES, boxIdsOfWire, WIRE_TONES } from './whiteboard-constants.ts';
import type { BoxRole } from './whiteboard-constants.ts';
import type { Board, Box, Element, Wire } from './contracts/whiteboard.ts';

type ElementKind = Element['kind'];
type ElementOfKind<Kind extends ElementKind> = Extract<Element, { kind: Kind }>;

interface BoardIndex {
  elementCount: number;
  strokeCount: number;
  assetRefCount: Map<string, number>;
  dependentIdsByBoxId: Map<string, readonly string[] | Set<string>>;
  stepBoxIds: Set<string>;
  anchoredIds: Set<string>;
  linkedBoxIds: Set<string>;
  boxIdsBySourcePath: Map<string, Set<string>>;
  boxIdsByTitle: Map<string, Set<string>>;
  wireCountByStyleSlot: number[];
  boxCountByChangeSlot: number[];
  boxCountByRoleSlot: number[];
  asideBoxCount: number;
}

interface WireStyle {
  tone: Wire['tone'];
  dashed: boolean;
}

const WIRE_STYLES: readonly WireStyle[] = WIRE_TONES.flatMap((tone) => [false, true].map((dashed) => ({ tone, dashed })));

const MAX_DEPENDENT_ARRAY_LENGTH = 16;
const indexByElements = new WeakMap<Board['elements'], BoardIndex>();

function assetIdOf(element: Element | undefined): string | null {
  return element?.kind === 'box' ? element.media?.asset ?? null : null;
}

function countAsset(index: BoardIndex, assetId: string | null, step: number): void {
  if (assetId === null) return;
  const count = (index.assetRefCount.get(assetId) ?? 0) + step;
  if (count > 0) {
    index.assetRefCount.set(assetId, count);
    return;
  }
  index.assetRefCount.delete(assetId);
}

function wireStyleSlotOf(wire: Wire): number {
  return WIRE_TONES.indexOf(wire.tone) * 2 + (wire.dashed ? 1 : 0);
}

function countLayoutParts(index: BoardIndex, element: Element, step: number): void {
  if (element.kind === 'wire') {
    index.wireCountByStyleSlot[wireStyleSlotOf(element)] += step;
    return;
  }
  if (element.kind !== 'box') return;
  index.boxCountByChangeSlot[BOX_CHANGES.indexOf(element.change)] += step;
  if (element.role !== null) index.boxCountByRoleSlot[BOX_ROLES.indexOf(element.role)] += step;
  if (element.place === 'aside') index.asideBoxCount += step;
}

function usedWireStylesOf(index: BoardIndex): WireStyle[] {
  return WIRE_STYLES.filter((_style, slot) => (index.wireCountByStyleSlot[slot] ?? 0) > 0);
}

function usedBoxChangesOf(index: BoardIndex): Set<Box['change']> {
  return new Set(BOX_CHANGES.filter((_change, slot) => (index.boxCountByChangeSlot[slot] ?? 0) > 0));
}

function usedBoxRolesOf(index: BoardIndex): Set<BoxRole> {
  return new Set(BOX_ROLES.filter((_role, slot) => (index.boxCountByRoleSlot[slot] ?? 0) > 0));
}

function boxIdsDependedOnBy(element: Element): readonly string[] {
  if (element.kind === 'wire') return boxIdsOfWire(element);
  if (element.kind === 'frame') return element.contains;
  return [];
}

function trackStep(index: BoardIndex, element: Element, isPresent: boolean): void {
  if (element.kind !== 'box' || element.step === null) return;
  if (isPresent) {
    index.stepBoxIds.add(element.id);
    return;
  }
  index.stepBoxIds.delete(element.id);
}

function hasAnchorRef(element: Element): boolean {
  return element.kind === 'box' && element.refs.length > 0;
}

function trackAnchor(index: BoardIndex, element: Element): void {
  if (hasAnchorRef(element)) {
    index.anchoredIds.add(element.id);
    return;
  }
  index.anchoredIds.delete(element.id);
}

function trackLink(index: BoardIndex, element: Element): void {
  const isLinked = element.kind === 'box' && (element.media?.link ?? null) !== null;
  if (isLinked) {
    index.linkedBoxIds.add(element.id);
    return;
  }
  index.linkedBoxIds.delete(element.id);
}

function titleKeyOf(title: string): string {
  return title.trim().toLowerCase();
}

function sourcePathOf(element: Element): string | null {
  if (element.kind !== 'box' || element.media?.source?.from !== 'file') return null;
  return element.media.source.path;
}

function addKeyedId(idsByKey: Map<string, Set<string>>, key: string, id: string): void {
  const ids = idsByKey.get(key);
  if (ids) {
    ids.add(id);
    return;
  }
  idsByKey.set(key, new Set([id]));
}

function removeKeyedId(idsByKey: Map<string, Set<string>>, key: string, id: string): void {
  const ids = idsByKey.get(key);
  if (!ids) return;
  ids.delete(id);
  if (ids.size === 0) idsByKey.delete(key);
}

function trackBoxKeys(index: BoardIndex, element: Element, isPresent: boolean): void {
  if (element.kind !== 'box') return;
  const changeKeyedId = isPresent ? addKeyedId : removeKeyedId;
  changeKeyedId(index.boxIdsByTitle, titleKeyOf(element.title), element.id);
  const sourcePath = sourcePathOf(element);
  if (sourcePath !== null) changeKeyedId(index.boxIdsBySourcePath, sourcePath, element.id);
}

function linkDependent(index: BoardIndex, element: Element, elements: Board['elements']): void {
  for (const boxId of new Set(boxIdsDependedOnBy(element))) {
    const dependentIds = index.dependentIdsByBoxId.get(boxId);
    if (!dependentIds) {
      index.dependentIdsByBoxId.set(elements.storedIdOf(boxId) ?? boxId, [element.id]);
      continue;
    }
    if (dependentIds instanceof Set) {
      dependentIds.add(element.id);
      continue;
    }
    if (dependentIds.length < MAX_DEPENDENT_ARRAY_LENGTH) {
      index.dependentIdsByBoxId.set(boxId, dependentIds.concat(element.id));
      continue;
    }
    index.dependentIdsByBoxId.set(boxId, new Set([...dependentIds, element.id]));
  }
}

function unlinkDependent(index: BoardIndex, element: Element): void {
  for (const boxId of new Set(boxIdsDependedOnBy(element))) {
    const dependentIds = index.dependentIdsByBoxId.get(boxId);
    if (dependentIds instanceof Set) {
      dependentIds.delete(element.id);
      if (dependentIds.size === 0) index.dependentIdsByBoxId.delete(boxId);
      continue;
    }
    if (!dependentIds?.includes(element.id)) continue;
    if (dependentIds.length === 1) {
      index.dependentIdsByBoxId.delete(boxId);
      continue;
    }
    index.dependentIdsByBoxId.set(boxId, dependentIds.filter((dependentId) => dependentId !== element.id));
  }
}

function withStoredId(elements: Board['elements'], element: Element): Element {
  return { ...element, id: elements.storedIdOf(element.id) ?? element.id };
}

function addToIndex(index: BoardIndex, element: Element, elements: Board['elements']): void {
  index.elementCount += 1;
  if (element.kind === 'stroke') index.strokeCount += 1;
  countAsset(index, assetIdOf(element), 1);
  countLayoutParts(index, element, 1);
  linkDependent(index, element, elements);
  trackStep(index, element, true);
  trackAnchor(index, element);
  trackLink(index, element);
  trackBoxKeys(index, element, true);
}

function removeFromIndex(index: BoardIndex, element: Element): void {
  index.elementCount -= 1;
  if (element.kind === 'stroke') index.strokeCount -= 1;
  countAsset(index, assetIdOf(element), -1);
  countLayoutParts(index, element, -1);
  unlinkDependent(index, element);
  trackStep(index, element, false);
  index.anchoredIds.delete(element.id);
  index.linkedBoxIds.delete(element.id);
  trackBoxKeys(index, element, false);
}

function emptyIndex(): BoardIndex {
  return { elementCount: 0, strokeCount: 0, assetRefCount: new Map(), dependentIdsByBoxId: new Map(), stepBoxIds: new Set(), anchoredIds: new Set(), linkedBoxIds: new Set(), boxIdsBySourcePath: new Map(), boxIdsByTitle: new Map(), wireCountByStyleSlot: WIRE_STYLES.map(() => 0), boxCountByChangeSlot: BOX_CHANGES.map(() => 0), boxCountByRoleSlot: BOX_ROLES.map(() => 0), asideBoxCount: 0 };
}

interface LinkedIds {
  wireIds: string[];
  boxIds: string[];
}

function linkedIdsOf(elements: Board['elements'], selectedBoxIds: readonly string[]): LinkedIds {
  const { dependentIdsByBoxId } = boardIndexOf(elements);
  const selected = new Set(selectedBoxIds);
  const wireIds = new Set<string>();
  const boxIds = new Set<string>();
  for (const boxId of selectedBoxIds) {
    for (const dependentId of dependentIdsByBoxId.get(boxId) ?? []) {
      const wire = elements.get(dependentId);
      if (wire?.kind !== 'wire') continue;
      wireIds.add(wire.id);
      for (const endBoxId of boxIdsOfWire(wire)) if (!selected.has(endBoxId)) boxIds.add(endBoxId);
    }
  }
  return { wireIds: [...wireIds], boxIds: [...boxIds] };
}

function boardIndexOf(elements: Board['elements']): BoardIndex {
  const known = indexByElements.get(elements);
  if (known) return known;
  const index = emptyIndex();
  for (const element of elements.values()) addToIndex(index, element, elements);
  indexByElements.set(elements, index);
  return index;
}

async function indexBoardInSlices(elements: Board['elements'], elementsPerSlice: number, yieldBetweenSlices: () => Promise<unknown>): Promise<void> {
  if (indexByElements.has(elements)) return;
  const index = emptyIndex();
  let indexedSinceYield = 0;
  for (const element of elements.values()) {
    addToIndex(index, element, elements);
    indexedSinceYield += 1;
    if (indexedSinceYield < elementsPerSlice) continue;
    indexedSinceYield = 0;
    await yieldBetweenSlices();
    if (indexByElements.has(elements)) return;
  }
  indexByElements.set(elements, index);
}

function copyOfIndex(index: BoardIndex): BoardIndex {
  return {
    elementCount: index.elementCount,
    strokeCount: index.strokeCount,
    assetRefCount: new Map(index.assetRefCount),
    dependentIdsByBoxId: new Map([...index.dependentIdsByBoxId].map(([boxId, dependentIds]) => [boxId, dependentIds instanceof Set ? new Set(dependentIds) : dependentIds])),
    stepBoxIds: new Set(index.stepBoxIds),
    anchoredIds: new Set(index.anchoredIds),
    linkedBoxIds: new Set(index.linkedBoxIds),
    boxIdsBySourcePath: new Map([...index.boxIdsBySourcePath].map(([sourcePath, boxIds]) => [sourcePath, new Set(boxIds)])),
    boxIdsByTitle: new Map([...index.boxIdsByTitle].map(([titleKey, boxIds]) => [titleKey, new Set(boxIds)])),
    wireCountByStyleSlot: [...index.wireCountByStyleSlot],
    boxCountByChangeSlot: [...index.boxCountByChangeSlot],
    boxCountByRoleSlot: [...index.boxCountByRoleSlot],
    asideBoxCount: index.asideBoxCount,
  };
}

function copyOfElements(elements: Board['elements']): Board['elements'] {
  const copied = elements.copy();
  const known = indexByElements.get(elements);
  if (known) indexByElements.set(copied, copyOfIndex(known));
  return copied;
}

function elementsOfKind<Kind extends ElementKind>(board: Board, kind: Kind): ElementOfKind<Kind>[] {
  return [...board.elements.valuesOfKind(kind)];
}

function storeElement(elements: Board['elements'], element: Element): void {
  const index = indexByElements.get(elements);
  const previous = elements.get(element.id);
  elements.put(element);
  if (!index) return;
  const stored = withStoredId(elements, element);
  if (!previous) {
    addToIndex(index, stored, elements);
    return;
  }
  countAsset(index, assetIdOf(previous), -1);
  countAsset(index, assetIdOf(element), 1);
  countLayoutParts(index, previous, -1);
  countLayoutParts(index, stored, 1);
  unlinkDependent(index, previous);
  linkDependent(index, stored, elements);
  trackStep(index, previous, false);
  trackStep(index, stored, true);
  trackAnchor(index, stored);
  trackLink(index, stored);
  trackBoxKeys(index, withStoredId(elements, previous), false);
  trackBoxKeys(index, stored, true);
}

function appendElement(elements: Board['elements'], element: Element): void {
  dropElement(elements, element.id);
  storeElement(elements, element);
}

function dropElement(elements: Board['elements'], id: string): void {
  const previous = elements.get(id);
  if (!previous) return;
  elements.remove(id);
  const index = indexByElements.get(elements);
  if (index) removeFromIndex(index, previous);
}

function boxIdsShowingFile(elements: Board['elements'], sourcePath: string): string[] {
  return [...boardIndexOf(elements).boxIdsBySourcePath.get(sourcePath) ?? []];
}

function boxIdsTitled(elements: Board['elements'], title: string): string[] {
  return [...boardIndexOf(elements).boxIdsByTitle.get(titleKeyOf(title)) ?? []];
}

function assetIdsOf(board: Board): Set<string> {
  return new Set(boardIndexOf(board.elements).assetRefCount.keys());
}

export type { LinkedIds };
export { appendElement, assetIdOf, assetIdsOf, boardIndexOf, boxIdsShowingFile, boxIdsTitled, linkedIdsOf, boxIdsDependedOnBy, copyOfElements, dropElement, elementsOfKind, indexBoardInSlices, storeElement, usedBoxChangesOf, usedBoxRolesOf, usedWireStylesOf };
