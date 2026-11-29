import type { SessionDoc } from '#shared/contracts/session.ts';
import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';
import { findSessionUi } from '../session-card/card-registry.ts';
import { onSessionDocsApplied, sessionDocsOf, sessionIdsWithDocs } from '../state/collections/session-docs.ts';

type DocEditorUi = typeof import('./doc-editor-ui.ts');
export type DocSource = import('./doc-editor-ui.ts').DocSource;

let paintedSessionIds = new Set<string>();

export function docsOf(sessionId: string): readonly SessionDoc[] {
  return sessionDocsOf(sessionId);
}

export function hasSessionDocs(sessionId: string): boolean {
  return docsOf(sessionId).length > 0;
}

function paintDocsButton(sessionId: string) {
  const docsButton = findSessionUi(sessionId)?.btnDocs;
  if (docsButton) docsButton.hidden = !hasSessionDocs(sessionId);
}

let loadedEditorUi: DocEditorUi | null = null;
let pendingEditorUiLoad: Promise<DocEditorUi | null> | null = null;

function loadEditorUi(): Promise<DocEditorUi | null> {
  pendingEditorUiLoad ??= import('./doc-editor-ui.ts').then(
    (editorUi) => {
      loadedEditorUi = editorUi;
      return editorUi;
    },
    (error: unknown) => {
      pendingEditorUiLoad = null;
      reportToServerLog('doc-editor', `doc editor failed to load: ${describeFailure(error)}`);
      return null;
    },
  );
  return pendingEditorUiLoad;
}

export function openDocEditor(sessionId: string) {
  void loadEditorUi().then((editorUi) => editorUi?.openDocEditor(sessionId));
}

export function openDocEditorOn(source: DocSource) {
  void loadEditorUi().then((editorUi) => editorUi?.openDocEditorOn(source));
}

export function applyDocsToOpenEditor(sourceKey: string) {
  loadedEditorUi?.applyDocsToOpenEditor(sourceKey);
}

function repaintSessionDocs(sessionIds: Iterable<string>) {
  for (const sessionId of sessionIds) {
    paintDocsButton(sessionId);
    applyDocsToOpenEditor(sessionId);
  }
}

onSessionDocsApplied((message) => {
  const currentSessionIds = new Set(sessionIdsWithDocs());
  const touchedSessionIds = message.type === 'session-docs-changed' ? [message.id] : [...new Set([...paintedSessionIds, ...currentSessionIds])];
  paintedSessionIds = currentSessionIds;
  repaintSessionDocs(touchedSessionIds);
});
