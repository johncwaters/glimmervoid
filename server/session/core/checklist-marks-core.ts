import type { DisplayChecklist } from '../../../shared/contracts/display-components.ts';
import type { SessionDisplay, SessionDisplayState } from '../../../shared/contracts/session-displays.ts';
import { shownViewOf, stateOfKept } from './kept-views-core.ts';
import type { KeptViews, OperatorMark } from './kept-views-core.ts';

const OPERATOR_MARKS_KEPT_MAX = 100;

type ChecklistItem = DisplayChecklist['items'][number];

function checklistOf(display: SessionDisplay, elementId: string): DisplayChecklist | null {
  const element = Object.hasOwn(display.elements, elementId) ? display.elements[elementId] : undefined;
  return element?.type === 'checklist' ? element : null;
}

function isMarkOfItem(mark: OperatorMark, elementId: string, item: Pick<ChecklistItem, 'id' | 'label'>): boolean {
  return mark.elementId === elementId && mark.itemId === item.id && mark.label === item.label;
}

function markableChecklistOf(display: SessionDisplay, elementId: string): DisplayChecklist | null {
  const checklist = checklistOf(display, elementId);
  return checklist?.interactive === true && checklist.submission === undefined ? checklist : null;
}

function withMarkedItems(checklist: DisplayChecklist, elementId: string, marks: readonly OperatorMark[]): DisplayChecklist {
  const items = checklist.items.map((item) => {
    const mark = marks.find((held) => isMarkOfItem(held, elementId, item));
    return mark === undefined ? item : { ...item, status: mark.isChecked ? 'done' as const : 'todo' as const };
  });
  return { ...checklist, items };
}

export function markedStateOf(kept: KeptViews): SessionDisplayState {
  const state = stateOfKept(kept);
  const { display } = state;
  if (display === null || kept.operatorMarks.length === 0) return state;
  const elements = Object.fromEntries(Object.entries(display.elements).map(([elementId, element]) => {
    const checklist = markableChecklistOf(display, elementId);
    return [elementId, checklist === null ? element : withMarkedItems(checklist, elementId, kept.operatorMarks)];
  }));
  return { ...state, display: { ...display, elements } };
}

function withOperatorMarks(kept: KeptViews, marks: readonly OperatorMark[], isReplaced: (earlier: OperatorMark) => boolean): KeptViews {
  return { ...kept, operatorMarks: [...marks, ...kept.operatorMarks.filter((earlier) => !isReplaced(earlier))].slice(0, OPERATOR_MARKS_KEPT_MAX) };
}

export function withSentMarks(kept: KeptViews, elementId: string, { items }: DisplayChecklist): KeptViews {
  const checkedMarks = items.filter((item) => item.status === 'done').map(({ id, label }) => ({ elementId, itemId: id, label, isChecked: true }));
  return withOperatorMarks(kept, checkedMarks, (earlier) => items.some((item) => isMarkOfItem(earlier, elementId, item)));
}

export function withCheckedItem(kept: KeptViews, mark: OperatorMark): { ok: true; next: KeptViews } | { ok: false; error: string } {
  const view = shownViewOf(kept);
  const checklist = view === null ? null : checklistOf(view.display, mark.elementId);
  if (checklist === null) return { ok: false, error: 'That checklist is no longer on display' };
  if (checklist.interactive !== true) return { ok: false, error: 'That checklist is read-only' };
  if (checklist.submission !== undefined) return { ok: false, error: 'This checklist has already been submitted' };
  const { elementId, itemId, label } = mark;
  if (!checklist.items.some((item) => isMarkOfItem(mark, elementId, item))) return { ok: false, error: 'That step changed; check it again' };
  return { ok: true, next: withOperatorMarks(kept, [mark], (earlier) => isMarkOfItem(earlier, elementId, { id: itemId, label })) };
}

function markedDisplaysOf(kept: KeptViews, mark: OperatorMark): { display: SessionDisplay; items: DisplayChecklist['items'] }[] {
  return kept.views.flatMap(({ display }) => {
    const items = checklistOf(display, mark.elementId)?.items ?? [];
    return items.some((item) => isMarkOfItem(mark, mark.elementId, item)) ? [{ display, items }] : [];
  });
}

function movedItemOf(kept: KeptViews, display: SessionDisplay, mark: OperatorMark): { elementId: string; item: ChecklistItem } | null {
  const markedDisplays = markedDisplaysOf(kept, mark);
  if (markedDisplays.length === 0) return null;
  const isRenamed = checklistOf(display, mark.elementId) === null;
  const elementIds = isRenamed ? Object.keys(display.elements) : [mark.elementId];
  const steps = elementIds.flatMap((elementId) => (markableChecklistOf(display, elementId)?.items ?? []).map((item) => ({ elementId, item })));
  const sameLabelSteps = steps.filter(({ item }) => item.label === mark.label);
  if (sameLabelSteps.length > 0) {
    const [step] = sameLabelSteps;
    const wasLabelShared = markedDisplays.some(({ items }) => items.filter((item) => item.label === mark.label).length > 1);
    const wasBesideMarkedList = isRenamed && markedDisplays.some((marked) => checklistOf(marked.display, step.elementId) !== null);
    return sameLabelSteps.length > 1 || wasLabelShared || wasBesideMarkedList ? null : step;
  }
  if (isRenamed) return null;
  const reworded = steps.find(({ item }) => item.id === mark.itemId);
  if (reworded === undefined) return null;
  const earlierLabels = new Set(markedDisplays.flatMap(({ items }) => items.map((item) => item.label)));
  const isSameList = steps.some(({ item }) => earlierLabels.has(item.label));
  return isSameList && !earlierLabels.has(reworded.item.label) ? reworded : null;
}

export function withHeldMarks(kept: KeptViews): { kept: KeptViews; heldMarks: readonly OperatorMark[] } {
  const display = shownViewOf(kept)?.display;
  if (display === undefined) return { kept, heldMarks: [] };
  const isShownStep = (mark: OperatorMark) => (markableChecklistOf(display, mark.elementId)?.items ?? []).some((item) => isMarkOfItem(mark, mark.elementId, item));
  const heldMarks = kept.operatorMarks.filter(isShownStep);
  const sources = new Set(heldMarks);
  for (const mark of kept.operatorMarks) {
    if (sources.has(mark)) continue;
    const moved = movedItemOf(kept, display, mark);
    if (moved === null || heldMarks.some((held) => isMarkOfItem(held, moved.elementId, moved.item))) continue;
    heldMarks.push({ ...mark, elementId: moved.elementId, itemId: moved.item.id, label: moved.item.label });
    sources.add(mark);
  }
  if (heldMarks.length === 0) return { kept, heldMarks };
  return { kept: withOperatorMarks(kept, heldMarks, (earlier) => sources.has(earlier)), heldMarks };
}

export function heldMarksNotes(heldMarks: readonly OperatorMark[]): string[] {
  if (heldMarks.length === 0) return [];
  const marks = heldMarks.map(({ itemId, isChecked }) => `${itemId} ${isChecked ? 'checked' : 'unchecked'}`).join(', ');
  return [`The operator's own checklist marks were kept over the statuses you sent: ${marks}; give a step that is really new a new id and label`];
}
