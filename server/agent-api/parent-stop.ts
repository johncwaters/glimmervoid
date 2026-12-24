import type { SessionEndCause } from '../../shared/contracts/telemetry.ts';
import type { ChildParent } from './home-parent.ts';

const PARENT_STOP_EVENTS: ReadonlySet<string> = new Set(['user_kill', 'user_reset']);

function onParentStopped(parent: ChildParent, closeChild: (cause?: SessionEndCause) => void): () => void {
  const closeChildOnStop = ({ event }: { event?: string }) => {
    if (!PARENT_STOP_EVENTS.has(event ?? '') || parent.pendingRestart) return;
    closeChild();
  };
  const closeChildAtTeardown = (ending?: { cause: SessionEndCause }) => closeChild(ending?.cause);
  parent.on('state-change', closeChildOnStop);
  parent.on('teardown', closeChildAtTeardown);
  return () => {
    parent.off('state-change', closeChildOnStop);
    parent.off('teardown', closeChildAtTeardown);
  };
}

export { onParentStopped };
