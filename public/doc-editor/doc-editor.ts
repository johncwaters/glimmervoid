import type { SessionDoc } from '#shared/contracts/session.ts';
import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';
import { onSessionDocsApplied, sessionDocsOf, sessionIdsWithDocs } from '../state/collections/session-docs.ts';

type DocEditorUi = typeof import('./doc-editor-ui.ts');
export type DocSource = import('./doc-editor-ui.ts').DocSource;
export type DocPaneHost = import('./doc-editor-ui.ts').DocPaneHost;
export type DocCloseCause = import('./doc-editor-ui.ts').DocCloseCause;

let paintedSessionIds = new Set<string>();

export function docsOf(sessionId: string): readonly SessionDoc[] {
  return sessionDocsOf(sessionId);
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

export function openDocEditor(sessionId: string, placement?: { pane: DocPaneHost; docPath: string }) {
  void loadEditorUi().then((editorUi) => {
    if (!editorUi) {
      placement?.pane.close();
      return;
    }
    editorUi.openDocEditor(sessionId, placement);
  });
}

export function openDocEditorOn(source: DocSource) {
  void loadEditorUi().then((editorUi) => {
    if (!editorUi) {
      source.pane?.close();
      return;
    }
    editorUi.openDocEditorOn(source);
  });
}

export function isDocEditorOpen(): boolean {
  return loadedEditorUi?.isDocEditorOpen() ?? false;
}

export function applyDocsToOpenEditor(sourceKey: string) {
  loadedEditorUi?.applyDocsToOpenEditor(sourceKey);
}

function repaintSessionDocs(sessionIds: Iterable<string>) {
  for (const sessionId of sessionIds) applyDocsToOpenEditor(sessionId);
}

onSessionDocsApplied((message) => {
  const currentSessionIds = new Set(sessionIdsWithDocs());
  const touchedSessionIds = message.type === 'session-docs-changed' ? [message.id] : [...new Set([...paintedSessionIds, ...currentSessionIds])];
  paintedSessionIds = currentSessionIds;
  repaintSessionDocs(touchedSessionIds);
});
