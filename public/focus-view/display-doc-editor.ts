import type { SessionDoc } from '#shared/contracts/session.ts';
import type { DocCloseCause, DocPaneHost } from '../doc-editor/doc-editor.ts';
import { isDocEditorOpen, openDocEditor } from '../doc-editor/doc-editor.ts';
import { displayClosedAtOf, displayOf } from '../state/collections/session-displays.ts';
import { sessionDocsOf } from '../state/collections/session-docs.ts';
import { docOfItem, paneItemOf } from './display-pane-core.ts';

export interface DisplayDocHost extends DocPaneHost {
  requestClose: (afterClose: () => void) => void;
  cancelCloseRequest: () => void;
}

export type DisplayDocClosedBy = DocCloseCause | 'another-opener';

type OpenDocHost = (onClosed: (closedBy: DisplayDocClosedBy) => void) => DisplayDocHost;

interface OpenDoc {
  host: DisplayDocHost;
  viewKey: string;
}

interface WantedDoc {
  sessionId: string;
  viewKey: string;
  doc: SessionDoc;
}

type CloseDocEditorThen = (afterClose: () => void) => void;

let closeEditorOfHoldingPaneThen: CloseDocEditorThen | null = null;
let handoverAskedForViewKey: string | null = null;

interface DisplayDocEditor {
  syncDocEditor: () => void;
  editShownDoc: () => void;
  closeDocEditorThen: CloseDocEditorThen;
}

export function createDisplayDocEditor(openDocHost: OpenDocHost, readSessionId: () => string | null, onClose: () => void): DisplayDocEditor {
  let openDoc: OpenDoc | null = null;
  let closeAskedForViewKey: string | null = null;
  let yieldedViewKey: string | null = null;
  const wantedDocOf = (sessionId: string | null): WantedDoc | null => {
    if (sessionId === null) return null;
    const paneItem = paneItemOf(displayOf(sessionId), sessionDocsOf(sessionId), displayClosedAtOf(sessionId));
    const doc = paneItem === null ? undefined : docOfItem(paneItem);
    return paneItem === null || doc === undefined ? null : { sessionId, viewKey: `${sessionId}:${paneItem.key}`, doc };
  };
  const forgetOpenDoc = (): void => {
    openDoc = null;
    closeAskedForViewKey = null;
    if (closeEditorOfHoldingPaneThen !== closeDocEditorThen) return;
    closeEditorOfHoldingPaneThen = null;
    handoverAskedForViewKey = null;
  };
  const closeDocEditorThen: CloseDocEditorThen = (afterClose) => {
    if (!openDoc) {
      afterClose();
      return;
    }
    openDoc.host.requestClose(() => {
      forgetOpenDoc();
      afterClose();
    });
  };
  const openWantedDoc = (wanted: WantedDoc): void => {
    const host = openDocHost((closedBy) => {
      if (openDoc?.host !== host) return;
      const closedViewKey = openDoc.viewKey;
      forgetOpenDoc();
      if (closedBy === 'operator') {
        onClose();
        return;
      }
      yieldedViewKey = closedViewKey;
    });
    openDoc = { host, viewKey: wanted.viewKey };
    closeEditorOfHoldingPaneThen = closeDocEditorThen;
    openDocEditor(wanted.sessionId, { pane: host, docPath: wanted.doc.path });
  };
  const syncDocEditor = (): void => {
    const sessionId = readSessionId();
    const wanted = wantedDocOf(sessionId);
    const wantedViewKey = wanted?.viewKey ?? `${sessionId}:none`;
    if (openDoc && openDoc.viewKey === wantedViewKey) {
      if (closeAskedForViewKey === null && handoverAskedForViewKey === null) return;
      closeAskedForViewKey = null;
      handoverAskedForViewKey = null;
      openDoc.host.cancelCloseRequest();
      return;
    }
    if (openDoc) {
      if (closeAskedForViewKey === wantedViewKey) return;
      closeAskedForViewKey = wantedViewKey;
      closeDocEditorThen(syncDocEditor);
      return;
    }
    if (wanted === null || wanted.viewKey === yieldedViewKey) return;
    if (closeEditorOfHoldingPaneThen) {
      if (handoverAskedForViewKey === wantedViewKey) return;
      handoverAskedForViewKey = wantedViewKey;
      closeEditorOfHoldingPaneThen(syncDocEditor);
      return;
    }
    if (isDocEditorOpen()) return;
    openWantedDoc(wanted);
  };
  const editShownDoc = (): void => {
    const wanted = wantedDocOf(readSessionId());
    if (openDoc || wanted === null) return;
    yieldedViewKey = null;
    if (closeEditorOfHoldingPaneThen) {
      handoverAskedForViewKey = wanted.viewKey;
      closeEditorOfHoldingPaneThen(syncDocEditor);
      return;
    }
    openWantedDoc(wanted);
  };
  return { syncDocEditor, editShownDoc, closeDocEditorThen };
}
