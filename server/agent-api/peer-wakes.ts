import type { Session } from '../../session/sessions.ts';
import { PEER_MESSAGE_LINE } from '../../shared/glimmervoid-lines.ts';
import { STATES } from '../../shared/states.ts';
import { unrefTimer, type TimerHandle } from '../../shared/timer-deps.ts';
import { decideWake, WAKE_TURN_START_TIMEOUT_MS } from '../core/child-channel-core.ts';
import { hasWakingUnread, highestWakingSeq } from '../core/mailbox-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';

const UNSUBMITTED_WAKE_RETRY_MS = 30_000;

type WakeTimers = Pick<AgentApiRuntime, 'setTimeoutFn' | 'clearTimeoutFn'>;

function createWakeRetries({ setTimeoutFn, clearTimeoutFn }: WakeTimers, onDue: (recipient: Session) => void) {
  const timerBySession = new WeakMap<Session, TimerHandle>();

  function cancel(recipient: Session): void {
    const timer = timerBySession.get(recipient);
    if (timer) clearTimeoutFn(timer);
    timerBySession.delete(recipient);
  }

  function schedule(recipient: Session, delayMs: number): void {
    cancel(recipient);
    timerBySession.set(recipient, unrefTimer(setTimeoutFn(() => {
      timerBySession.delete(recipient);
      onDue(recipient);
    }, delayMs)));
  }

  return { schedule, cancel };
}

function createPeerWakes({ peerInboxes, setTimeoutFn, clearTimeoutFn }: Pick<AgentApiRuntime, 'peerInboxes'> & WakeTimers, channels: ChildChannels, onSubmitted: (recipientId: string, throughSeq: number) => void) {
  const sessionsWithPendingWake = new WeakSet<Session>();
  const retries = createWakeRetries({ setTimeoutFn, clearTimeoutFn }, wake);

  function wake(recipient: Session): void {
    const inbox = peerInboxes.get(recipient.id);
    if (!inbox || recipient._destroyed || recipient.state === STATES.DORMANT) return;
    const decision = decideWake({
      isRecipientBetweenTurns: recipient.isBetweenTurns(),
      hasUnread: hasWakingUnread(inbox),
      isWakePending: sessionsWithPendingWake.has(recipient),
      msSinceOperatorInput: channels.msSinceOperatorInputOf(recipient),
      hasOperatorDraft: channels.hasOperatorDraftOf(recipient),
    });
    if (decision.kind === 'none') return;
    if (decision.kind === 'hold') {
      retries.schedule(recipient, decision.retryInMs);
      return;
    }
    const submittedSeq = highestWakingSeq(inbox);
    const isTyped = channels.submitWakeLine(recipient, PEER_MESSAGE_LINE, (isSubmitted) => {
      sessionsWithPendingWake.delete(recipient);
      if (!isSubmitted) {
        retries.schedule(recipient, UNSUBMITTED_WAKE_RETRY_MS);
        return;
      }
      onSubmitted(recipient.id, submittedSeq);
    });
    if (!isTyped) {
      retries.schedule(recipient, WAKE_TURN_START_TIMEOUT_MS);
      return;
    }
    sessionsWithPendingWake.add(recipient);
  }

  return { wake, cancel: retries.cancel };
}

export { createPeerWakes };
