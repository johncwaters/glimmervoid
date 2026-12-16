import type { Board, Box, BoxMedia, Element as BoardElement, LinkStateOfBox, Op, Wire } from '#shared/contracts/whiteboard.ts';
import { AnchorRef, BOX_CHANGES, MediaLink, SIDES, STEP_STATUSES, WHITEBOARD_LIMITS, WIRE_TONES } from '#shared/contracts/whiteboard.ts';
import { isLinkableMediaKind } from '#shared/contracts/whiteboard-link-core.ts';
import { DEVICE_CATALOG, DEVICE_FITS, DEVICE_NAMES } from '#shared/whiteboard-devices.ts';
import type { BoardLayout } from '#shared/whiteboard-layout-core.ts';
import { wireStyleKey } from '#shared/whiteboard-layout-core.ts';

export type LegendEntry = Board['legend'][number];
export type InspectChoice = { value: string; text: string };
export type FieldCommit = (fields: Record<string, unknown>) => void;
export type Side = (typeof SIDES)[number];
type StepChoice = 'none' | (typeof STEP_STATUSES)[number];

export interface WireStyle {
  tone: Wire['tone'];
  dashed: boolean;
}

export interface BoardInspectorOptions {
  container: HTMLElement;
  currentBoard: () => Board | null;
  layout: () => BoardLayout | null;
  sendOps: (ops: Op[]) => Promise<boolean>;
  codeSessionChoices: () => readonly InspectChoice[];
  openRef: (ref: string) => void;
  linkStateOf: (boxId: string) => LinkStateOfBox | null;
  addNoteOn: (boxId: string) => void;
  frameSelectedBoxes: () => void;
  stackSelectedBoxes: () => void;
  removeSelected: () => void;
}

export interface SelectionActions {
  addNoteOn: (boxId: string) => void;
  frameSelectedBoxes: () => void;
  stackSelectedBoxes: () => void;
  removeSelected: () => void;
}

export const NEW_REF = 'README.md';
export const LINK_PATH_MAX_LENGTH = MediaLink.shape.path.maxLength ?? WHITEBOARD_LIMITS.ref;
export const EMPTY_LINK_PATH_HINT = 'Give the file path relative to the code session worktree.';

const WIRE_TONE_LABELS: Readonly<Record<Wire['tone'], string>> = { plain: 'Plain', fail: 'Failure', join: 'Join' };
const CHANGE_LABELS: Readonly<Record<Box['change'], string>> = { none: 'Unchanged', added: 'Added', removed: 'Removed', relabeled: 'Renamed' };
const STEP_CHOICE_LABELS: Readonly<Record<StepChoice, string>> = { none: 'Not a step', planned: 'Planned', building: 'Building', landed: 'Landed' };
const SIDE_LABELS: Readonly<Record<Side | 'auto', string>> = { auto: 'Auto', left: 'Left', right: 'Right', top: 'Top', bottom: 'Bottom' };
const DEVICE_FIT_LABELS: Readonly<Record<(typeof DEVICE_FITS)[number], string>> = { fill: 'Fill the screen', fit: 'Show all' };

function choicesOf<Value extends string>(values: readonly Value[], labels: Readonly<Record<Value, string>>): InspectChoice[] {
  return values.map((value) => ({ value, text: labels[value] }));
}

export const CHANGE_CHOICES = choicesOf(BOX_CHANGES, CHANGE_LABELS);
export const STEP_CHOICES = choicesOf(['none', ...STEP_STATUSES], STEP_CHOICE_LABELS);
export const SIDE_CHOICES = choicesOf(['auto', ...SIDES], SIDE_LABELS);
export const DEVICE_CHOICES: readonly InspectChoice[] = DEVICE_NAMES.map((name) => ({ value: name, text: DEVICE_CATALOG[name].label }));
export const FIT_CHOICES = choicesOf(DEVICE_FITS, DEVICE_FIT_LABELS);

const WIRE_STYLES: readonly WireStyle[] = WIRE_TONES.flatMap((tone) => [false, true].map((dashed) => ({ tone, dashed })));

export function selectOptionsOf(choices: readonly InspectChoice[]): { value: string; label: string }[] {
  return choices.map((choice) => ({ value: choice.value, label: choice.text }));
}

export function validRefOf(text: string): string | null {
  const ref = text.trim();
  return AnchorRef.safeParse(ref).success ? ref : null;
}

export function linkedFileStatusText(media: BoxMedia, linkState: LinkStateOfBox | null): string {
  if (linkState) return linkState.text;
  return media.link ? 'In sync with the file' : 'Not linked: the card is a board copy';
}

export function linkedFileStateKey(media: BoxMedia, linkState: LinkStateOfBox | null): string {
  return linkState?.state ?? (media.link ? 'in-sync' : 'unlinked');
}

export function linkableMediaOf(box: Box | null): BoxMedia | null {
  const media = box?.media ?? null;
  return media && isLinkableMediaKind(media.kind) ? media : null;
}

export function sideOf(choice: string): Side | null {
  return SIDES.find((side) => side === choice) ?? null;
}

export function laidOutBoxPlace(layout: BoardLayout | null, boxId: string): { x: number; y: number } | null {
  const laidOut = layout?.elements.find((element) => element.id === boxId);
  if (!layout || laidOut?.kind !== 'box') return null;
  return { x: laidOut.x, y: laidOut.y - layout.pinnedOffsetY };
}

export function wireStyleLabel(style: WireStyle): string {
  return style.dashed ? `${WIRE_TONE_LABELS[style.tone]}, dashed` : WIRE_TONE_LABELS[style.tone];
}

export function legendStylesOf(board: Board): WireStyle[] {
  const shownKeys = new Set(board.legend.map((entry) => wireStyleKey(entry.tone, entry.dashed)));
  for (const wire of board.elements.valuesOfKind('wire')) shownKeys.add(wireStyleKey(wire.tone, wire.dashed));
  return WIRE_STYLES.filter((style) => shownKeys.has(wireStyleKey(style.tone, style.dashed)));
}

export function legendWithLabel(legend: readonly LegendEntry[], style: WireStyle, label: string): LegendEntry[] {
  const entryByKey = new Map(legend.map((entry) => [wireStyleKey(entry.tone, entry.dashed), entry]));
  const editedKey = wireStyleKey(style.tone, style.dashed);
  entryByKey.set(editedKey, { tone: style.tone, dashed: style.dashed, label });
  if (!label) entryByKey.delete(editedKey);
  return [...entryByKey.values()];
}

export function replaceListItem<Item>(items: readonly Item[], index: number, value: Item): Item[] {
  return items.map((existing, itemIndex) => (itemIndex === index ? value : existing));
}

export function removeListItem<Item>(items: readonly Item[], index: number): Item[] {
  return items.filter((_existing, itemIndex) => itemIndex !== index);
}

export function soleSelectedElementOf(board: Board, selectedIds: ReadonlySet<string>): BoardElement | null {
  if (selectedIds.size !== 1) return null;
  const [selectedId] = selectedIds;
  return selectedId === undefined ? null : (board.elements.get(selectedId) ?? null);
}

export function selectedElementsOf(board: Board, selectedIds: ReadonlySet<string>): BoardElement[] {
  return [...selectedIds].flatMap((selectedId) => board.elements.get(selectedId) ?? []);
}

export function actionSlugOf(label: string): string {
  return label.toLowerCase().replaceAll(' ', '-');
}
