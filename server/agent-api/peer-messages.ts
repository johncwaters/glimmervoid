import type { Session } from '../../session/sessions.ts';
import { clock } from '../../shared/clock.ts';
import { SHELL_AGENT_ID } from '../../shared/contracts/config.ts';
import type { AgentReadReply } from '../../shared/contracts/session.ts';
import { PEER_MESSAGE_LINE } from '../../shared/glimmervoid-lines.ts';
import { errorMessage } from '../../shared/text.ts';
import { COMMAND_ROUTES, type SessionRoleFacts } from '../../session/core/session-routes.ts';
import type { AgentReplyOf } from '../core/agent-api-core.ts';
import { formatChannelReadCursor } from '../core/child-channel-core.ts';
import type { ChannelPageCursor } from '../core/child-channel-core.ts';
import { drainMailboxPage, EMPTY_MAILBOX, hasWakingUnread, matchesMailboxCursor, postToMailbox, quietMailbox } from '../core/mailbox-core.ts';
import type { Mailbox } from '../core/mailbox-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels, InTurnNoticeOrigin } from './child-channels.ts';
import { refusal } from './child-requests.ts';
import { createPeerInboxFiles } from './peer-inbox-files.ts';
import { createPeerWakes } from './peer-wakes.ts';

const PEER_CHANNEL_NAME = 'other sessions';
const KEPT_INBOX_CAUSES: ReadonlySet<string> = new Set(['server_stopped', 'replaced']);

function whyUnreachable(sender: Session, recipient: Session, recipientFacts: SessionRoleFacts): string | null {
  if (recipient === sender) return 'a session cannot message itself';
  if (recipient.agentId === SHELL_AGENT_ID) return `${recipient.name} is a shell with no agent to read a message`;
  if (!COMMAND_ROUTES.read(recipientFacts).answers) return `${recipient.name} is a lane, which takes no messages`;
  if (!recipient.hasLivePty) return `${recipient.name} is not running, so nothing was sent`;
  return null;
}

function createPeerInboxes({ peerInboxes, peerInboxFiles, logger }: Pick<AgentApiRuntime, 'peerInboxes' | 'peerInboxFiles' | 'logger'>, syncUnreadFlag: (sessionId: string) => void) {
  const files = createPeerInboxFiles({ peerInboxes, peerInboxFiles, logger }, syncUnreadFlag);

  function put(sessionId: string, inbox: Mailbox): void {
    peerInboxes.set(sessionId, inbox);
    syncUnreadFlag(sessionId);
  }

  function add(recipientId: string, text: string): Promise<string | null> {
    put(recipientId, postToMailbox(peerInboxes.get(recipientId) ?? EMPTY_MAILBOX, { author: 'peer', text, at: clock.nowMs(), wakes: true }));
    return files.save(recipientId);
  }

  function quiet(sessionId: string, throughSeq?: number): void {
    const inbox = peerInboxes.get(sessionId);
    if (!inbox) return;
    put(sessionId, quietMailbox(inbox, throughSeq));
    files.saveSoon(sessionId);
  }

  function drain(recipientId: string, cursor?: ChannelPageCursor): AgentReadReply['channels'][number] | null {
    const inbox = peerInboxes.get(recipientId);
    if (!inbox || (cursor && !matchesMailboxCursor(inbox, cursor))) return null;
    if (inbox.unread.length === 0 && inbox.droppedCount === 0) return null;
    const { mailbox, drained } = drainMailboxPage(inbox, (seq, offset) => formatChannelReadCursor({ side: 'toPeer', childId: recipientId, seq, offset }));
    put(recipientId, mailbox);
    files.saveSoon(recipientId);
    const entries = drained.entries.map(({ author, ...entry }) => ({ from: author, ...entry }));
    return { sessionId: recipientId, name: PEER_CHANNEL_NAME, entries, dropped: drained.droppedCount, nextCursor: drained.nextCursor };
  }

  return { load: files.load, forget: files.forget, add, quiet, drain };
}

function createPeerMessages(runtime: AgentApiRuntime, channels: ChildChannels) {
  const { peerInboxes, logger } = runtime;
  const inboxes = createPeerInboxes(runtime, channels.syncUnreadFlag);
  const watchedSessions = new WeakSet<Session>();
  const wakes = createPeerWakes(runtime, channels, (recipientId, throughSeq) => {
    inboxes.quiet(recipientId, throughSeq);
    logger.warn(`[peer-messages] wake line submitted to ${recipientId}: quieted through seq ${throughSeq}`);
  });

  function wakeOnceLoaded(session: Session): void {
    if (session._destroyed) return;
    inboxes.load(session.id)
      .then((isLoaded) => { if (isLoaded) wakes.wake(session); })
      .catch((error: unknown) => { logger.warn(`[peer-messages] ${session.id} could not be told of its messages: ${errorMessage(error)}`); });
  }

  function watchSession(session: Session): void {
    if (watchedSessions.has(session)) return;
    watchedSessions.add(session);
    channels.watchOperatorInput(session);
    session.on('state-change', () => wakeOnceLoaded(session));
    session.on('turn-end-held', () => wakeOnceLoaded(session));
    session.once('teardown', (ending?: { cause: string }) => {
      wakes.cancel(session);
      if (!KEPT_INBOX_CAUSES.has(ending?.cause ?? '')) inboxes.forget(session.id);
    });
    wakeOnceLoaded(session);
  }

  async function post(recipient: Session, text: string): Promise<AgentReplyOf<'send'>> {
    watchSession(recipient);
    const isLoaded = await inboxes.load(recipient.id);
    if (!isLoaded) return refusal(503, `the messages already saved for ${recipient.name} cannot be read right now, so nothing was sent; try again shortly`);
    if (recipient._destroyed) return refusal(409, `${recipient.name} has ended, so nothing was sent`);
    const saving = inboxes.add(recipient.id, text);
    wakes.wake(recipient);
    const saveProblem = await saving;
    if (saveProblem === null) return { status: 200, body: { ok: true } };
    return refusal(503, `the message is on its way, but a restart before it is read would lose it: ${saveProblem}`);
  }

  function takeInTurnNotice(sessionId: string, { path, via }: InTurnNoticeOrigin): string | null {
    const inbox = peerInboxes.get(sessionId);
    if (!inbox || !hasWakingUnread(inbox)) return null;
    const quiets = path === 'hook';
    if (quiets) inboxes.quiet(sessionId);
    logger.warn(`[peer-messages] in-turn notice to ${sessionId} by ${path} ${via}: ${quiets ? 'quieted' : 'left waking'}`);
    return PEER_MESSAGE_LINE;
  }

  return { post, drain: inboxes.drain, takeInTurnNotice, watchSession };
}

type PeerMessages = ReturnType<typeof createPeerMessages>;

export { createPeerMessages, whyUnreachable };
export type { PeerMessages };
