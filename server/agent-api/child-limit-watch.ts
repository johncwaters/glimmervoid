import type { Session } from '../../session/sessions.ts';
import { STATES, type SessionState } from '../../shared/states.ts';
import { describeStopNote } from '../core/child-channel-core.ts';
import { isAtUsageLimit } from './account-limits.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';

const RESTING_STATES: readonly SessionState[] = [STATES.IDLE, STATES.COMPLETE];

function watchChildLimit(child: Session, runtime: AgentApiRuntime, tellParent: (text: string) => void) {
  let hasToldParent = false;

  function isStoppedByLimit(state: SessionState): boolean {
    hasToldParent = isAtUsageLimit(child, state, runtime);
    return hasToldParent;
  }

  const forgetOnNewTurn = ({ to }: { to: SessionState }) => {
    if (to === STATES.RUNNING) hasToldParent = false;
  };
  const tellLateLimit = ({ usageLimit }: { usageLimit: unknown }) => {
    if (usageLimit === null || hasToldParent || !RESTING_STATES.includes(child.state)) return;
    hasToldParent = true;
    tellParent(describeStopNote({ childName: child.name, state: child.state, lastMessage: null, isAtUsageLimit: true }));
  };
  child.on('state-change', forgetOnNewTurn);
  child.on('usage-limit-change', tellLateLimit);
  return {
    isStoppedByLimit,
    stopWatching: () => {
      child.off('state-change', forgetOnNewTurn);
      child.off('usage-limit-change', tellLateLimit);
    },
  };
}

export { watchChildLimit };
