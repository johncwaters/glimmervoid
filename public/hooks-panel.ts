import './hooks-panel.css';
import { flush } from 'solid-js';
import { createActionStatus } from './action-status.ts';
import { buildPanelSection, el, projectsOf } from './dom-helpers.ts';
import { textArea, textInput } from './ui/text-input.ts';
import { openConfirmDialog } from './session-card/modal.ts';
import { button } from './ui/button.ts';
import { checkbox, radio } from './ui/checkbox.ts';
import { select } from './ui/select.ts';
import { field } from './ui/field.ts';
import {
  ALL_PROJECTS_LABEL,
  DEFAULT_TIMEOUT_TEXT,
  DISCARD_TEXT,
  DISCARD_TITLE,
  EDITOR_HINT,
  EDIT_HOOK_TITLE,
  HOOK_TEMPLATES,
  HOOK_TYPE_OPTIONS,
  NEW_HOOK_TITLE,
  SHORTCUT_HINT,
  TEMPLATES_LABEL,
  draftProblem,
  emptyDraft,
  eventsOf,
  fromDraft,
  matcherHint,
  maxTimeoutOf,
  templateDraft,
  toDraft,
} from './hooks-view-core.ts';
import type { HookDraft, HookEvent, HookProject, HookRecord, HooksReport } from './hooks-view-core.ts';
import { focusNewHook, isHookEditorOpen, saveHookRecord } from './settings/hooks-list-state.ts';
import { hooksSnapshot, requestHooksReport } from './state/collections/hooks.ts';
import type { ViewRefreshReason } from './view-registry-core.ts';

let _root: HTMLDivElement | null = null;
let _draft: HookDraft | null = null;

let _draftAtLoad: string | null = null;
let _editorEl: HTMLElement | null = null;
let _editorStatus: ReturnType<typeof createActionStatus> | null = null;
let _editorSaveButton: HTMLButtonElement | null = null;
let _saving = false;

const buildSection = (title: string | null | undefined, hint?: string | null) => buildPanelSection('hooks', title, hint);

function buildField(label: string, control: HTMLElement, hint = '') {
  return field({ label, control, hint, layout: 'grid' });
}

function buildInput(value: string, placeholder: string, onInput: (value: string) => void) {
  return textInput({ value, placeholder, onInput });
}

function buildTextarea(value: string, onInput: (value: string) => void) {
  const area = textArea({ value, spellcheck: false, onInput });
  area.classList.add('hooks-command');
  return area;
}

function eventDescription(events: HookEvent[], eventName: string): string {
  return events.find((entry) => entry.name === eventName)?.description ?? '';
}

function buildEventSelect(draft: HookDraft, events: HookEvent[], onChange: (value: string) => void) {
  return select({ options: events.map((entry) => ({ value: entry.name, label: entry.name })), value: draft.event, onChange }).element;
}

function buildTypeRow(draft: HookDraft, onChange: (value: string) => void) {
  const row = el('div', 'hooks-type-row');
  row.setAttribute('role', 'radiogroup');
  for (const option of HOOK_TYPE_OPTIONS) {
    row.append(radio({ name: 'hooks-type', value: option.value, label: option.label, checked: draft.type === option.value, onSelect: () => onChange(option.value) }).element);
  }
  return row;
}

function buildProjectPicker(draft: HookDraft, projects: HookProject[]) {
  const wrap = el('div', 'hooks-projects');
  if (projects.length === 0) {
    wrap.append(el('span', 'hooks-field-hint', ALL_PROJECTS_LABEL));
    return wrap;
  }
  const every = checkbox({ label: ALL_PROJECTS_LABEL, checked: draft.projects.length === 0 });
  const everyBox = every.input;
  wrap.append(every.element);
  const boxes: HTMLInputElement[] = [];
  for (const project of projects) {
    const choice = checkbox({
      label: projectChoiceLabel(project),
      value: project.id,
      checked: draft.projects.includes(project.id),
      onChange: () => {
        draft.projects = boxes.filter((entry) => entry.checked).map((entry) => entry.value);
        everyBox.checked = draft.projects.length === 0;
      },
    });
    boxes.push(choice.input);
    wrap.append(choice.element);
  }
  everyBox.addEventListener('change', () => {
    if (!everyBox.checked) { everyBox.checked = draft.projects.length === 0; return; }
    for (const box of boxes) box.checked = false;
    draft.projects = [];
  });
  return wrap;
}

function projectChoiceLabel(project: HookProject): string | Node {
  if (project.agent === 'claude-code') return project.name;
  const label = document.createDocumentFragment();
  label.append(el('span', null, project.name), el('span', 'hooks-choice-note', `${project.agent}, hook never runs`));
  return label;
}

function buildTemplateRow(events: HookEvent[]) {
  const row = el('div', 'hooks-templates');
  row.append(el('span', 'hooks-templates-label', TEMPLATES_LABEL));
  for (const template of HOOK_TEMPLATES) {
    const chip = button({ variant: 'secondary', size: 'small', shape: 'pill', textCase: 'inline', label: template.label, onClick: () => openEditor(null, templateDraft(template, events)) });
    row.append(chip);
  }
  return row;
}

function setEditorError(text: string | null) {
  if (!_editorStatus) return;
  if (!text) { _editorStatus.clear(); return; }
  _editorStatus.show('error', text);
}

function buildEditor(draft: HookDraft, report: HooksReport | null) {
  const events = eventsOf(report);
  const projects = projectsOf<HookProject>(report);
  const section = buildSection(draft.id ? EDIT_HOOK_TITLE : NEW_HOOK_TITLE, EDITOR_HINT);
  section.classList.add('hooks-editor');
  const form = el('form', 'hooks-form');
  form.addEventListener('submit', (event) => { event.preventDefault(); submitEditor(); });
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); requestCloseEditor(); return; }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submitEditor(); }
  });
  if (!draft.id) form.append(buildTemplateRow(events));

  const matcherInput = buildInput(draft.matcher, '', (value) => { draft.matcher = value; });
  const commandField = buildField('Command', buildTextarea(draft.command, (value) => { draft.command = value; }), 'Runs through the shell with the event JSON on stdin. Exit 2 blocks the action where the event allows it.').element;
  const urlField = buildField('URL', buildInput(draft.url, 'http://127.0.0.1:8080/hook', (value) => { draft.url = value; }), 'Claude Code POSTs the event JSON to it.').element;
  const syncType = () => {
    commandField.hidden = draft.type !== 'command';
    urlField.hidden = draft.type !== 'http';
  };
  syncType();

  const matcherField = buildField('Matcher', matcherInput);
  const syncMatcher = () => {
    const entry = events.find((candidate) => candidate.name === draft.event);
    matcherField.setHint(matcherHint(events, draft.event));
    matcherInput.disabled = !!entry && !entry.matcher;
    if (matcherInput.disabled) { matcherInput.value = ''; draft.matcher = ''; }
  };
  syncMatcher();

  const timeoutInput = textInput({ type: 'number', value: draft.timeout, onInput: (value) => { draft.timeout = value; } });
  timeoutInput.classList.add('hooks-timeout');
  timeoutInput.inputMode = 'numeric';
  timeoutInput.min = '1';
  timeoutInput.max = String(maxTimeoutOf(report));

  const eventField = buildField('Event', buildEventSelect(draft, events, (value) => { draft.event = value; eventField.setHint(eventDescription(events, value)); syncMatcher(); }), eventDescription(events, draft.event));

  const enabledLabel = checkbox({ label: 'Enabled', checked: draft.enabled, onChange: (checked) => { draft.enabled = checked; } }).element;

  form.append(
    buildField('Name', buildInput(draft.name, 'Lint after edits', (value) => { draft.name = value; })).element,
    eventField.element,
    matcherField.element,
    buildField('Type', buildTypeRow(draft, (value) => { draft.type = value; syncType(); }), HOOK_TYPE_OPTIONS.map((option) => `${option.label}: ${option.hint}`).join(' ')).element,
    commandField,
    urlField,
    buildField('Timeout (seconds)', timeoutInput, DEFAULT_TIMEOUT_TEXT).element,
    buildField('Projects', buildProjectPicker(draft, projects)).element,
    buildField('', enabledLabel).element,
  );

  _editorStatus = createActionStatus('hooks-editor-status');
  const footer = el('div', 'hooks-editor-footer');
  const shortcut = el('span', 'hooks-editor-shortcut', SHORTCUT_HINT);
  const cancel = button({ variant: 'secondary', label: 'Cancel', action: 'cancel-hook-edit', onClick: requestCloseEditor });
  const save = button({ variant: 'primary', label: draft.id ? 'Save changes' : 'Add hook', action: 'save-hook' });
  save.type = 'submit';
  _editorSaveButton = save;
  footer.append(_editorStatus.element, shortcut, cancel, save);
  form.append(footer);
  section.append(form);
  return section;
}

function confirmDiscard(onDiscard: () => void) {
  if (!_draft || JSON.stringify(_draft) === _draftAtLoad) { onDiscard(); return; }
  openConfirmDialog({ title: DISCARD_TITLE, message: DISCARD_TEXT, confirmLabel: 'Discard', danger: true, onConfirm: onDiscard });
}

export function openEditor(hook: HookRecord | null, draft: HookDraft | null = null) {
  confirmDiscard(() => showEditor(hook, draft));
}

function showEditor(hook: HookRecord | null, draft: HookDraft | null) {
  const { report } = hooksSnapshot();
  _draft = draft || (hook ? toDraft(hook) : emptyDraft(eventsOf(report)));
  _editorEl = buildEditor(_draft, report);
  _draftAtLoad = JSON.stringify(_draft);
  isHookEditorOpen.update(true);
  paintEditorSlot();
  _editorEl.scrollIntoView({ block: 'nearest' });
  const first = _editorEl.querySelector('input[type=text]');
  if (first instanceof HTMLInputElement) first.focus();
}

function closeEditor() {
  _draft = null;
  _draftAtLoad = null;
  _editorEl = null;
  _editorStatus = null;
  _editorSaveButton = null;
  _saving = false;
  paintEditorSlot();
  isHookEditorOpen.update(false);
  flush();
  focusNewHook();
}

function requestCloseEditor() {
  confirmDiscard(closeEditor);
}

async function submitEditor() {
  if (!_draft || _saving) return;
  const { report } = hooksSnapshot();
  const problem = draftProblem(_draft, eventsOf(report), maxTimeoutOf(report));
  if (problem) { setEditorError(problem); return; }
  const savingStatus = _editorStatus;
  const saveButton = _editorSaveButton;
  _saving = true;
  savingStatus?.show('busy', 'Saving the hook.');
  if (saveButton) saveButton.disabled = true;
  const failureText = await saveHookRecord(fromDraft(_draft));
  _saving = false;
  if (saveButton) saveButton.disabled = false;
  if (savingStatus !== _editorStatus) return;
  if (failureText) { setEditorError(failureText); return; }
  closeEditor();
  requestHooksReport({ force: true });
}

function paintEditorSlot() {
  if (_editorEl && _editorEl.parentElement === _root) return;
  _root?.replaceChildren(...(_editorEl ? [_editorEl] : []));
}

export function renderHookEditor(container: HTMLElement) {
  _root = el('div', 'hooks-own');
  container.append(_root);
  paintEditorSlot();
}

export function refreshHooksPage(reason: ViewRefreshReason) {
  requestHooksReport({ force: reason !== 'shown' });
}
