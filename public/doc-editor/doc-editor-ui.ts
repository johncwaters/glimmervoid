import './doc-editor.css';
import { DEFAULT_REPLY_TIMEOUT_MS, requestFailureText } from '../action-status.ts';
import { sendControlRequest } from '../control-ws.ts';
import { docsOf } from './doc-editor.ts';
import sessionDocSaveAction from '../state/actions/session-doc-save.ts';
import type { ActionFailure } from '../state/define-action.ts';
import { el } from '../dom-helpers.ts';
import { applyDialogAria, createModalOverlay, openConfirmDialog } from '../session-card/modal.ts';
import { button } from '../ui/button.ts';
import { CLOSE_ICON_PATH, createLineIcon } from '../svg-dom.ts';
import { sheetWidthHandle, wireSheetWidth } from '../sheet-width.ts';
import { mountFullScreenButton } from '../whiteboard/MediaViewerHeader.tsx';
import { buildMarkupPane, disposeMarkupPane, forgetBlockPreviews, forgetDocHistory, forgetPreviewImages, isMarkupTextField, paintMarkupTools, previewEveryBlockOf, retryMissingImages, renderMarkup, stepDocEdit, wireMarkupPane } from './markup-pane.ts';
import type { DocFormat, MarkupHost } from './markup-pane.ts';
import { isFountainPath } from './fountain-style-core.ts';

const SESSION_DOC_CONFLICT_TEXT = 'The agent changed this file since you opened it. Reload to see its version.';
const SAVE_FAILED_TEXT = 'Save failed';

type DocReadOutcome = { ok: true; text: string; hash: string; format: DocFormat } | { ok: false; error: string | null };
type DocSaveOutcome = { ok: true; hash: string } | { ok: false; isConflict: boolean; error: string | null };

export type DocCloseCause = 'operator';

export interface DocPaneHost {
  panel: HTMLElement;
  titleId: string;
  close: (closedBy?: DocCloseCause) => void;
  isClosed: () => boolean;
  onExternalClose: (handler: () => void) => void;
  onCloseRequest?: (handler: (afterClose: () => void, isStillWanted: () => boolean) => void) => void;
}

export interface DocSource {
  key: string;
  docs: () => readonly { path: string; name: string }[];
  isSaveable: (docPath: string) => boolean;
  conflictText: string;
  unsaveableText: string;
  read: (docPath: string) => Promise<DocReadOutcome>;
  save: (docPath: string, text: string, baseHash: string) => Promise<DocSaveOutcome>;
  readImage?: (docPath: string, imageSource: string) => Promise<Blob | null>;
  pane?: DocPaneHost;
  firstDocPath?: string;
}

interface OpenEditor extends MarkupHost {
  source: DocSource;
  docPath: string;
  openedDocPath: string | null;
  hasUnsavedChanges: boolean;
  needsReload: boolean;
  title: HTMLElement;
  select: HTMLSelectElement;
  status: HTMLElement;
  btnReload: HTMLButtonElement;
  autosaveTimer: ReturnType<typeof setTimeout> | null;
  pendingSave: Promise<boolean> | null;
  close: (closedBy?: DocCloseCause) => void;
}

const AUTOSAVE_DELAY_MS = 1000;

let openEditor: OpenEditor | null = null;

function fillDocPicker(editor: OpenEditor) {
  const docs = editor.source.docs();
  editor.select.replaceChildren(...docs.map((doc) => {
    const option = el('option', null, doc.name);
    option.value = doc.path;
    option.selected = doc.path === editor.docPath;
    return option;
  }));
  editor.select.hidden = docs.length < 2;
  editor.title.textContent = docs.find((doc) => doc.path === editor.docPath)?.name ?? editor.title.textContent;
}

function paintControls(editor: OpenEditor) {
  editor.select.disabled = editor.isBusy;
  editor.btnReload.hidden = !editor.needsReload;
  editor.btnReload.disabled = editor.isBusy || !editor.source.isSaveable(editor.docPath);
  paintMarkupTools(editor);
}

function setStatus(editor: OpenEditor, text: string, tone: 'quiet' | 'warn' = 'quiet') {
  editor.status.textContent = text;
  editor.status.dataset.tone = tone;
}

function showUnsavedChanges(editor: OpenEditor) {
  if (editor.needsReload) return;
  if (!editor.source.isSaveable(editor.docPath)) {
    setStatus(editor, editor.source.unsaveableText, 'warn');
    return;
  }
  setStatus(editor, 'Unsaved changes');
}

function cancelAutosave(editor: OpenEditor) {
  if (editor.autosaveTimer !== null) clearTimeout(editor.autosaveTimer);
  editor.autosaveTimer = null;
}

function scheduleAutosave(editor: OpenEditor) {
  cancelAutosave(editor);
  if (editor.needsReload || !editor.hasUnsavedChanges) return;
  editor.autosaveTimer = setTimeout(() => {
    editor.autosaveTimer = null;
    void saveDoc(editor);
  }, AUTOSAVE_DELAY_MS);
}

function confirmDiscard(title: string, onDiscard: () => void) {
  openConfirmDialog({ title, message: 'Your unsaved edits will be lost.', confirmLabel: 'Discard', danger: true, onConfirm: onDiscard });
}

async function saveEveryChange(editor: OpenEditor): Promise<boolean> {
  while (editor.hasUnsavedChanges) {
    cancelAutosave(editor);
    const isSaved = await saveDoc(editor);
    if (!isSaved || openEditor !== editor) return false;
  }
  return true;
}

async function whenChangesAreSaved(editor: OpenEditor, title: string, proceed: () => void, isStillWanted: () => boolean = () => true) {
  const isEverythingSaved = await saveEveryChange(editor);
  if (openEditor !== editor || !isStillWanted()) return;
  if (isEverythingSaved) {
    proceed();
    return;
  }
  confirmDiscard(title, proceed);
}

type DocRequestOutcome = { reply: Awaited<ReturnType<typeof sendControlRequest>> | null; failureText: string | null };

async function docRequestOutcome(sendDocRequest: () => ReturnType<typeof sendControlRequest>): Promise<DocRequestOutcome> {
  try {
    return { reply: await sendDocRequest(), failureText: null };
  } catch (reason) {
    return { reply: null, failureText: requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS) };
  }
}

async function readSessionDoc(sessionId: string, docPath: string): Promise<DocReadOutcome> {
  const { reply, failureText } = await docRequestOutcome(() => sendControlRequest('session-doc-read', { id: sessionId, path: docPath }, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS }));
  const response = reply?.type === 'session-doc-response' ? reply : null;
  if (!response?.ok || response.text === undefined || response.hash === undefined) return { ok: false, error: response?.error || failureText };
  return { ok: true, text: response.text, hash: response.hash, format: isFountainPath(docPath) ? 'fountain' : 'markdown' };
}

function saveFailureOf(failure: ActionFailure): { isConflict: boolean; error: string | null } {
  const reply = failure.refusedReply;
  if (reply === null) return { isConflict: false, error: requestFailureText(new Error(failure.cause), DEFAULT_REPLY_TIMEOUT_MS) };
  const response = reply.type === 'session-doc-save-result' ? reply : null;
  return { isConflict: response?.conflict === true, error: response?.error || null };
}

function saveFailureText(failure: ActionFailure): string {
  const { isConflict, error } = saveFailureOf(failure);
  if (isConflict) return SESSION_DOC_CONFLICT_TEXT;
  return error ?? SAVE_FAILED_TEXT;
}

async function saveSessionDoc(sessionId: string, docPath: string, text: string, baseHash: string): Promise<DocSaveOutcome> {
  const outcome = await sessionDocSaveAction({ id: sessionId, path: docPath, text, baseHash, describeFailure: saveFailureText });
  if (!outcome.ok) return { ok: false, ...saveFailureOf(outcome) };
  const reply = outcome.reply;
  if (reply.type !== 'session-doc-save-result' || reply.hash === undefined) return { ok: false, isConflict: false, error: null };
  return { ok: true, hash: reply.hash };
}

function blobOfBase64(base64: string, mime: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mime });
}

let imageReadsInFlight: Promise<unknown> = Promise.resolve();

function readSessionDocImage(sessionId: string, docPath: string, imageSource: string): Promise<Blob | null> {
  const imageRead = imageReadsInFlight.then(() => requestSessionDocImage(sessionId, docPath, imageSource));
  imageReadsInFlight = imageRead.catch(() => null);
  return imageRead;
}

async function requestSessionDocImage(sessionId: string, docPath: string, imageSource: string): Promise<Blob | null> {
  const { reply } = await docRequestOutcome(() => sendControlRequest('session-doc-asset-read', { id: sessionId, path: docPath, src: imageSource }, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS }));
  const response = reply?.type === 'session-doc-asset-response' ? reply : null;
  if (!response?.ok || response.base64 === undefined || response.mime === undefined) return null;
  return blobOfBase64(response.base64, response.mime);
}

function sessionDocSource(sessionId: string): DocSource {
  return {
    key: sessionId,
    docs: () => docsOf(sessionId),
    isSaveable: (docPath) => docsOf(sessionId).some((doc) => doc.path === docPath),
    conflictText: SESSION_DOC_CONFLICT_TEXT,
    unsaveableText: 'This doc is no longer surfaced, so it cannot be saved.',
    read: (docPath) => readSessionDoc(sessionId, docPath),
    save: (docPath, text, baseHash) => saveSessionDoc(sessionId, docPath, text, baseHash),
    readImage: (docPath, imageSource) => readSessionDocImage(sessionId, docPath, imageSource),
  };
}

async function loadDoc(editor: OpenEditor, docPath: string) {
  cancelAutosave(editor);
  if (editor.docPath !== docPath) forgetBlockPreviews(editor);
  forgetPreviewImages(editor);
  forgetDocHistory(editor);
  editor.docPath = docPath;
  editor.isBusy = true;
  editor.baseHash = null;
  editor.textarea.readOnly = true;
  fillDocPicker(editor);
  setStatus(editor, 'Loading document.');
  paintControls(editor);
  const read = await editor.source.read(docPath);
  if (openEditor !== editor || editor.docPath !== docPath) return;
  editor.isBusy = false;
  editor.textarea.readOnly = false;
  editor.needsReload = !read.ok;
  if (!read.ok) {
    setStatus(editor, read.error || 'Could not open this doc', 'warn');
    paintControls(editor);
    return;
  }
  editor.textarea.value = read.text;
  editor.format = read.format;
  editor.baseHash = read.hash;
  if (editor.openedDocPath !== docPath) previewEveryBlockOf(editor, editor.textarea.value);
  editor.openedDocPath = docPath;
  editor.hasUnsavedChanges = false;
  renderMarkup(editor);
  setStatus(editor, '');
  paintControls(editor);
}

function saveDoc(editor: OpenEditor): Promise<boolean> {
  editor.pendingSave ??= writeDoc(editor).finally(() => { editor.pendingSave = null; });
  return editor.pendingSave;
}

async function writeDoc(editor: OpenEditor): Promise<boolean> {
  if (!editor.hasUnsavedChanges) return true;
  if (editor.baseHash === null || editor.needsReload || !editor.source.isSaveable(editor.docPath)) return false;
  const savedPath = editor.docPath;
  const savedText = editor.textarea.value;
  const saved = await editor.source.save(savedPath, savedText, editor.baseHash);
  if (openEditor !== editor || editor.docPath !== savedPath) return false;
  if (!saved.ok) {
    editor.needsReload = saved.isConflict;
    setStatus(editor, saved.isConflict ? editor.source.conflictText : saved.error || 'Save failed', 'warn');
    paintControls(editor);
    return false;
  }
  editor.baseHash = saved.hash;
  editor.hasUnsavedChanges = editor.textarea.value !== savedText;
  retryMissingImages(editor);
  setStatus(editor, 'Saved');
  if (editor.hasUnsavedChanges) showUnsavedChanges(editor);
  paintControls(editor);
  scheduleAutosave(editor);
  return true;
}

function editorShortcutOf(event: KeyboardEvent): 'save' | 'undo' | 'redo' | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  const isLatinLetterKey = /^[a-z]$/i.test(event.key);
  const key = isLatinLetterKey ? event.key.toLowerCase() : event.code.replace(/^Key/, '').toLowerCase();
  if (key === 's') return 'save';
  if (key === 'y' && event.ctrlKey) return 'redo';
  if (key !== 'z') return null;
  return event.shiftKey ? 'redo' : 'undo';
}

export function openDocEditor(sessionId: string, placement?: { pane: DocPaneHost; docPath: string }) {
  openDocEditorOn({ ...sessionDocSource(sessionId), pane: placement?.pane, firstDocPath: placement?.docPath });
}

const DOC_SHEET_WIDTH_BOUNDS = { minPx: 320, maxPx: 16384 };
const DOC_SHEET_WIDTH_KEY_STEP_PX = 40;
const DOC_SHEET_MARGIN_PX = 64;

export function openDocEditorOn(source: DocSource) {
  const firstDoc = source.docs().find((doc) => doc.path === source.firstDocPath) ?? source.docs()[0];
  if (!firstDoc || source.pane?.isClosed()) return;
  if (openEditor) {
    if (!source.pane && !openEditor.source.pane) return;
    if (openEditor.source.pane) openEditor.source.pane.close();
    if (openEditor) openEditor.close();
  }
  const requestClose = () => { void whenChangesAreSaved(currentEditor, 'Close this doc?', () => currentEditor.close('operator')); };
  const pane = source.pane;
  const modal = pane ? null : createModalOverlay({ dialogClass: 'doc-editor', closeOnBackdrop: false, onEscape: requestClose });
  const dialog = pane?.panel ?? modal?.dialog;
  if (!dialog) return;
  const titleId = pane ? pane.titleId : 'doc-editor-title';
  const title = el('h3', 'sr-only', firstDoc.name);
  title.id = titleId;
  const select = el('select', 'plan-control doc-editor-picker');
  select.setAttribute('aria-label', 'Doc');
  const status = el('span', 'doc-editor-status-text');
  status.setAttribute('role', 'status');
  const btnReload = button({ variant: 'secondary', size: 'small', label: 'Reload', action: 'reload-doc' });
  const btnClose = button({ variant: 'icon', size: 'small', label: 'Close', icon: createLineIcon(CLOSE_ICON_PATH), action: 'close-doc-editor' });
  const markup = buildMarkupPane();
  const controls = el('div', 'doc-editor-controls');
  controls.append(select, markup.btnUndo, markup.btnRedo, markup.btnPreviewAll, btnReload);
  if (pane) mountFullScreenButton(controls, pane.panel, 'small');
  controls.append(btnClose);
  const footer = el('div', 'doc-editor-footer');
  footer.append(markup.hint, status);
  const textarea = el('textarea');
  const body = el('div', 'doc-editor-body');
  body.append(markup.root);
  dialog.append(title, controls, body, footer);
  if (modal) {
    const widthHandle = sheetWidthHandle('Doc width');
    dialog.append(widthHandle);
    applyDialogAria(dialog, titleId);
    let operatorWidthPx: number | null = null;
    wireSheetWidth({
      widthHost: modal.overlay,
      sheet: dialog,
      handle: widthHandle,
      widthProperty: '--doc-sheet-width',
      bounds: DOC_SHEET_WIDTH_BOUNDS,
      keyStepPx: DOC_SHEET_WIDTH_KEY_STEP_PX,
      reservePx: DOC_SHEET_MARGIN_PX,
      getStoredWidth: () => operatorWidthPx,
      setStoredWidth: (widthPx) => { operatorWidthPx = widthPx; },
    });
  }

  const currentEditor: OpenEditor = {
    source, docPath: firstDoc.path, openedDocPath: null, format: 'markdown', baseHash: null, hasUnsavedChanges: false, isBusy: false, needsReload: false,
    title, select, textarea, markup, status, btnReload, autosaveTimer: null, pendingSave: null,
    readImage: (imageSource) => source.readImage?.(currentEditor.docPath, imageSource) ?? Promise.resolve(null),
    close: (closedBy) => {
      cancelAutosave(currentEditor);
      openEditor = null;
      disposeMarkupPane(markup);
      if (pane) {
        pane.close(closedBy);
        return;
      }
      modal?.close();
    },
  };
  openEditor = currentEditor;
  if (pane) {
    pane.onExternalClose(() => {
      if (openEditor !== currentEditor) return;
      cancelAutosave(currentEditor);
      void saveDoc(currentEditor);
      openEditor = null;
      disposeMarkupPane(markup);
    });
    pane.onCloseRequest?.((afterClose, isStillWanted) => {
      void whenChangesAreSaved(currentEditor, 'Close this doc?', () => {
        currentEditor.close();
        afterClose();
      }, isStillWanted);
    });
    requestAnimationFrame(() => dialog.focus());
  }

  textarea.addEventListener('input', () => {
    currentEditor.hasUnsavedChanges = true;
    showUnsavedChanges(currentEditor);
    paintControls(currentEditor);
    scheduleAutosave(currentEditor);
  });
  dialog.addEventListener('keydown', (event) => {
    if (pane && event.key === 'Escape' && !event.defaultPrevented && document.fullscreenElement !== pane.panel) {
      event.preventDefault();
      requestClose();
      return;
    }
    const shortcut = editorShortcutOf(event);
    if (!shortcut || (shortcut !== 'save' && isMarkupTextField(markup, event.target))) return;
    event.preventDefault();
    if (shortcut !== 'save') {
      stepDocEdit(currentEditor, shortcut);
      return;
    }
    cancelAutosave(currentEditor);
    void saveDoc(currentEditor);
  });
  select.addEventListener('change', () => {
    const chosenPath = select.value;
    select.value = currentEditor.docPath;
    void whenChangesAreSaved(currentEditor, 'Open another doc?', () => { void loadDoc(currentEditor, chosenPath); });
  });
  wireMarkupPane(currentEditor);
  btnReload.addEventListener('click', () => {
    const reload = () => { void loadDoc(currentEditor, currentEditor.docPath); };
    if (!currentEditor.hasUnsavedChanges) {
      reload();
      return;
    }
    confirmDiscard('Reload this doc?', reload);
  });
  btnClose.addEventListener('click', requestClose);
  if (modal) {
    let pressStartTarget: EventTarget | null = null;
    modal.overlay.addEventListener('pointerdown', (event) => { pressStartTarget = event.target; });
    modal.overlay.addEventListener('click', (event) => {
      if (event.target !== modal.overlay || pressStartTarget !== modal.overlay) return;
      requestClose();
    });
  }

  void loadDoc(currentEditor, firstDoc.path);
}

export function isDocEditorOpen(): boolean {
  return openEditor !== null;
}

export function applyDocsToOpenEditor(sourceKey: string) {
  if (!openEditor || openEditor.source.key !== sourceKey) return;
  fillDocPicker(openEditor);
  paintControls(openEditor);
  if (openEditor.source.isSaveable(openEditor.docPath)) return;
  setStatus(openEditor, openEditor.source.unsaveableText, 'warn');
}
