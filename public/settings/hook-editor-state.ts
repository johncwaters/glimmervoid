import { flush, untrack } from 'solid-js';
import { projectsOf } from '../dom-helpers.ts';
import { DISCARD_TEXT, DISCARD_TITLE, draftProblem, emptyDraft, eventsOf, fromDraft, maxTimeoutOf, toDraft, withEventMatcher } from '../hooks-view-core.ts';
import type { HookDraft, HookEvent, HookProject, HookRecord } from '../hooks-view-core.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { hooksSnapshot, requestHooksReport } from '../state/collections/hooks.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { focusNewHook, saveHookRecord } from './hooks-list-state.ts';

interface EditorChoices {
  events: HookEvent[];
  projects: HookProject[];
  maxTimeoutSec: number;
}

export interface OpenHookEditor extends EditorChoices {
  openId: number;
  draft: HookDraft;
  draftAtOpen: string;
  status: { tone: 'busy' | 'error'; text: string } | null;
  isSaving: boolean;
}

export const hookEditor = createSyncedSignal<OpenHookEditor | null>(null);

let openCount = 0;
let isEditorFocusOwed = false;

function updateEditor(openId: number, change: Partial<OpenHookEditor>): void {
  const editor = hookEditor.peek();
  if (editor?.openId !== openId) return;
  hookEditor.update({ ...editor, ...change });
}

export function editDraft(change: Partial<HookDraft>): void {
  const editor = hookEditor.peek();
  if (!editor) return;
  updateEditor(editor.openId, { draft: withEventMatcher({ ...editor.draft, ...change }, editor.events) });
}

function confirmDiscard(onDiscard: () => void): void {
  const editor = hookEditor.peek();
  if (!editor || JSON.stringify(editor.draft) === editor.draftAtOpen) { onDiscard(); return; }
  openConfirmDialog({ title: DISCARD_TITLE, message: DISCARD_TEXT, confirmLabel: 'Discard', danger: true, onConfirm: onDiscard });
}

function currentChoices(): EditorChoices {
  return untrack(() => {
    const { report } = hooksSnapshot();
    return {
      events: eventsOf(report).map((event) => ({ ...event })),
      projects: projectsOf<HookProject>(report).map((project) => ({ ...project })),
      maxTimeoutSec: maxTimeoutOf(report),
    };
  });
}

export function openEditor(hook: HookRecord | null, draft: HookDraft | null = null): void {
  const choices = currentChoices();
  confirmDiscard(() => showEditor(hook, draft, choices));
}

function showEditor(hook: HookRecord | null, chosenDraft: HookDraft | null, choices: EditorChoices): void {
  const { events } = choices;
  const startDraft = chosenDraft ?? (hook ? untrack(() => toDraft(hook)) : emptyDraft(events));
  const draft = withEventMatcher(startDraft, events);
  openCount += 1;
  isEditorFocusOwed = true;
  hookEditor.update({ openId: openCount, draft, draftAtOpen: JSON.stringify(draft), ...choices, status: null, isSaving: false });
  flush();
}

export function placeEditor(section: HTMLElement | undefined): void {
  if (!section || !isEditorFocusOwed) return;
  isEditorFocusOwed = false;
  section.scrollIntoView({ block: 'nearest' });
  section.querySelector<HTMLInputElement>('input[type=text]')?.focus();
}

function closeEditor(): void {
  hookEditor.update(null);
  flush();
  focusNewHook();
}

export function requestCloseEditor(): void {
  confirmDiscard(closeEditor);
}

export async function submitEditor(): Promise<void> {
  const editor = hookEditor.peek();
  if (!editor || editor.isSaving) return;
  const { openId, draft, events, maxTimeoutSec } = editor;
  const problem = draftProblem(draft, events, maxTimeoutSec);
  if (problem) { updateEditor(openId, { status: { tone: 'error', text: problem } }); return; }
  updateEditor(openId, { isSaving: true, status: { tone: 'busy', text: 'Saving the hook.' } });
  const failureText = await saveHookRecord(fromDraft(draft));
  if (hookEditor.peek()?.openId !== openId) return;
  if (failureText) { updateEditor(openId, { isSaving: false, status: { tone: 'error', text: failureText } }); return; }
  closeEditor();
  requestHooksReport({ force: true });
}

export function editorKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') { event.preventDefault(); requestCloseEditor(); return; }
  if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
  event.preventDefault();
  void submitEditor();
}
