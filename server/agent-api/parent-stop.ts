import type { Session } from '../../session/sessions.ts';
import type { SessionEndCause } from '../../shared/contracts/telemetry.ts';
import { STATES } from '../../shared/states.ts';
import type { GlimmervoidConfig } from '../config-store.ts';
import type { ChildParent } from './home-parent.ts';

const PARENT_STOP_EVENTS: ReadonlySet<string> = new Set(['user_kill', 'user_reset']);

type AsleepStart = 'conversation-opened' | 'started-from-brief' | 'not-wanted' | 'start-failed';

function canStartAsleep({ projects }: Pick<GlimmervoidConfig, 'projects'>, { id: sessionId, _resumeSessionId, parent }: Pick<Session, 'id' | '_resumeSessionId' | 'parent'>): boolean {
  const wasStoppedByOperator = projects.some(({ id, wasActive }) => id === sessionId && wasActive === false);
  const hasSomethingToOpen = Boolean(_resumeSessionId) || parent !== null;
  return hasSomethingToOpen && !wasStoppedByOperator;
}

async function startAsleepRecipient(recipient: Session, resumePrompt: string, isStillWanted: () => boolean): Promise<AsleepStart> {
  if (!isStillWanted()) return 'not-wanted';
  let hasOpenedConversation = false;
  const noteConversationOpened = () => { hasOpenedConversation = true; };
  recipient.once('delivered-input', noteConversationOpened);
  try {
    await recipient.start({ resumePrompt });
  } finally {
    recipient.off('delivered-input', noteConversationOpened);
  }
  if (recipient.state === STATES.DORMANT || recipient.state === STATES.FAILED) return 'start-failed';
  return hasOpenedConversation ? 'conversation-opened' : 'started-from-brief';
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

export { canStartAsleep, onParentStopped, startAsleepRecipient };
