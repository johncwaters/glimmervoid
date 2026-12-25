import type { Session } from '../../session/sessions.ts';
import type { SessionEndCause } from '../../shared/contracts/telemetry.ts';
import type { GlimmervoidConfig } from '../config-store.ts';
import type { ChildParent } from './home-parent.ts';

const PARENT_STOP_EVENTS: ReadonlySet<string> = new Set(['user_kill', 'user_reset']);

function canResumeAsleep({ projects }: Pick<GlimmervoidConfig, 'projects'>, { id: sessionId, _resumeSessionId }: Pick<Session, 'id' | '_resumeSessionId'>): boolean {
  const wasStoppedByOperator = projects.some(({ id, wasActive }) => id === sessionId && wasActive === false);
  return Boolean(_resumeSessionId) && !wasStoppedByOperator;
}

function onParentStopped(parent: ChildParent, closeChild: () => void): () => void {
  const closeChildOnStop = ({ event }: { event?: string }) => {
    if (!PARENT_STOP_EVENTS.has(event ?? '') || parent.pendingRestart) return;
    closeChild();
  };
  const closeChildAtTeardown = (ending?: { cause: SessionEndCause }) => {
    if (ending?.cause !== 'server_stopped') closeChild();
  };
  parent.on('state-change', closeChildOnStop);
  parent.on('teardown', closeChildAtTeardown);
  return () => {
    parent.off('state-change', closeChildOnStop);
    parent.off('teardown', closeChildAtTeardown);
  };
}

export { canResumeAsleep, onParentStopped };
