import type { Session } from '../../session/sessions.ts';

const PARENT_STOP_EVENTS: ReadonlySet<string> = new Set(['user_kill', 'user_reset']);

function onParentStopped(parent: Session, closeChild: () => void): () => void {
  const closeChildOnStop = ({ event }: { event?: string }) => {
    if (!PARENT_STOP_EVENTS.has(event ?? '') || parent.pendingRestart) return;
    closeChild();
  };
  parent.on('state-change', closeChildOnStop);
  parent.on('teardown', closeChild);
  return () => {
    parent.off('state-change', closeChildOnStop);
    parent.off('teardown', closeChild);
  };
}

export { onParentStopped };
