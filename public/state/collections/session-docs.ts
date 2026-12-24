import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { SessionDoc } from '#shared/contracts/session.ts';
import { rowsAfterFullList } from '../full-list-core.ts';
import { defineCollection } from '../define-collection.ts';

interface SessionDocsCollectionState {
  docsBySessionId: Record<string, SessionDoc[]>;
  docOpensInFlight: string[];
  docSavesInFlight: string[];
}

const INITIAL_STATE: SessionDocsCollectionState = {
  docsBySessionId: {},
  docOpensInFlight: [],
  docSavesInFlight: [],
};

type SessionDocsAppliedListener = (message: ServerMessage) => void;

const appliedListeners = new Set<SessionDocsAppliedListener>();

const sessionDocsCollection = defineCollection<SessionDocsCollectionState>({
  name: 'session-docs',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message, { origin }) {
    if (message.type === 'session-docs-changed') {
      if (message.docs.length === 0) {
        delete draft.docsBySessionId[message.id];
        return;
      }
      draft.docsBySessionId[message.id] = message.docs;
      return;
    }
    if (message.type !== 'session-docs-snapshot') return;
    const listedDocs = Object.fromEntries(Object.entries(message.sessions).filter(([, docs]) => docs.length > 0));
    draft.docsBySessionId = rowsAfterFullList(draft.docsBySessionId, listedDocs, origin);
  },
  onApplied(message) {
    for (const listener of [...appliedListeners]) listener(message);
  },
});

export function sessionDocKey(sessionId: string, docPath: string): string {
  return `${sessionId}:${docPath}`;
}

export function sessionDocsOf(sessionId: string): readonly SessionDoc[] {
  return sessionDocsCollection.state.docsBySessionId[sessionId] ?? [];
}

export function sessionIdsWithDocs(): string[] {
  return Object.keys(sessionDocsCollection.state.docsBySessionId);
}

export function onSessionDocsApplied(listener: SessionDocsAppliedListener): () => void {
  appliedListeners.add(listener);
  return () => { appliedListeners.delete(listener); };
}

export default sessionDocsCollection;
