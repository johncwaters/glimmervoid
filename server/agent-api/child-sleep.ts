import { STATES, type SessionState } from '../../shared/states.ts';
import { isAtUsageLimit } from './account-limits.ts';
import type { AgentApiRuntime, ChannelLink } from './agent-api-context.ts';

const RESTING_STATES: readonly SessionState[] = [STATES.IDLE, STATES.COMPLETE];

function isAsleepUntilWake(link: ChannelLink | undefined, runtime: AgentApiRuntime): boolean {
  if (link === undefined || !RESTING_STATES.includes(link.child.state)) return false;
  return link.hasPendingWake() && !isAtUsageLimit(link.child, link.child.state, runtime);
}

function isRestingWithoutWake(link: ChannelLink): boolean {
  return !link.child._destroyed && RESTING_STATES.includes(link.child.state) && !link.hasPendingWake();
}

export { isAsleepUntilWake, isRestingWithoutWake, RESTING_STATES };
