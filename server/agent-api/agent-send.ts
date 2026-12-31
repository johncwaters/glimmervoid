import type { SessionRoleFacts } from '../../session/core/session-routes.ts';
import type { Session } from '../../session/sessions.ts';
import { clock } from '../../shared/clock.ts';
import type { AgentBoardRow, AgentSendRequest } from '../../shared/contracts/session.ts';
import { AGENT_MESSAGE_SENT_EVENT } from '../../shared/contracts/trace.ts';
import type { AgentMessageSignal } from '../../shared/contracts/trace.ts';
import type { AgentReplyOf } from '../core/agent-api-core.ts';
import { validateChildReplyAgainstContract } from '../core/output-contract-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';
import { refusal } from './child-requests.ts';
import type { ChildRequests } from './child-requests.ts';
import { resolveSendWords } from './operator-steering.ts';
import { whyUnreachable } from './peer-messages.ts';
import type { PeerMessages } from './peer-messages.ts';
import type { PlacedChildren } from './placed-children.ts';

type SendReply = Promise<AgentReplyOf<'send'>>;

interface SendTargets {
  placedChildren: PlacedChildren;
  peers: PeerMessages;
  roleFactsOf: (session: Session) => SessionRoleFacts;
  liveSessionRows: () => AgentBoardRow[];
}

type NamedTarget = { ok: true; id: string } | { ok: false; error: string };

function resolveTarget(liveRows: readonly AgentBoardRow[], target: string): NamedTarget {
  if (liveRows.some(({ id }) => id === target)) return { ok: true, id: target };
  const matches = liveRows.filter(({ name }) => name === target);
  if (matches.length > 1) return { ok: false, error: `"${target}" matches more than one session. Use a session id from glimmervoid sessions.` };
  return { ok: true, id: matches[0]?.id ?? target };
}

function noteAgentMessage(sender: Session, toSessionId: string, direction: AgentMessageSignal['direction']): void {
  const signal: AgentMessageSignal = { toSessionId, direction, ts: clock.nowMs() };
  sender.emit(AGENT_MESSAGE_SENT_EVENT, signal);
}

function createFamilySends(runtime: AgentApiRuntime, channels: ChildChannels, { postSaved, sendToLiveChild }: ChildRequests, placedChildren: PlacedChildren) {
  async function sendToSibling(session: Session, target: string, text: string): SendReply {
    const sibling = channels.findSiblingOf(session, target);
    if (!sibling.ok) return refusal(404, sibling.error);
    if (placedChildren.isPlaced(sibling.channel.childId)) return refusal(409, `${sibling.channel.childName} runs on another machine, where only your parent can message it; ask your parent to pass this on`);
    const limit = channels.checkAgentSend(session, sibling.channel.childId, text);
    if (!limit.ok) return refusal(429, limit.reason);
    const reply = await sendToLiveChild(sibling.channel, `${session.name} (${session.id}): ${text}`, 'sibling');
    if (!reply.body.ok) {
      limit.refund();
      return reply;
    }
    noteAgentMessage(session, sibling.channel.childId, 'toSibling');
    return reply;
  }

  function sendToParent(
    session: Session,
    parentId: string | undefined,
    text: string,
    capturedContract: ReturnType<AgentApiRuntime['childRecord']['outputContractOf']>,
  ): SendReply {
    if (runtime.agentSessions.get(session.id) !== session || !runtime.channelsByChildId.has(session.id)) {
      return Promise.resolve(refusal(409, 'this spawned session has ended or is no longer linked to its parent'));
    }
    const outputContract = capturedContract ?? runtime.childRecord.outputContractOf(session.id);
    let replyText = text;
    if (outputContract !== null) {
      const checked = validateChildReplyAgainstContract(outputContract, text);
      if (!checked.ok) return Promise.resolve(refusal(400, checked.error));
      replyText = checked.canonicalText;
    }
    if (parentId) noteAgentMessage(session, parentId, 'toParent');
    return postSaved(session.id, 'toParent', 'child', replyText);
  }

  async function sendToChild(session: Session, words: readonly string[]): SendReply {
    const [target = '', ...textWords] = words;
    const text = textWords.join(' ').trim();
    if (!text) return refusal(400, 'send needs the spawned session and the text, for example glimmervoid send <child> fix the failing test');
    const owned = channels.findChildOf(session, target);
    if (!owned.ok) return refusal(404, owned.error);
    const reply = placedChildren.isPlaced(owned.channel.childId) ? await placedChildren.send(owned.channel, text) : await sendToLiveChild(owned.channel, text);
    if (reply.body.ok) noteAgentMessage(session, owned.channel.childId, 'toChild');
    return reply;
  }

  return { sendToChild, sendToParent, sendToSibling };
}

function createAgentSends(runtime: AgentApiRuntime, channels: ChildChannels, childRequests: ChildRequests, { placedChildren, peers, roleFactsOf, liveSessionRows }: SendTargets) {
  const { channelsByChildId, listBoardSessions } = runtime;
  const { sendToChild, sendToParent, sendToSibling } = createFamilySends(runtime, channels, childRequests, placedChildren);
  const parentIdOf = (session: Session) => channelsByChildId.get(session.id)?.parentId;

  async function sendToPeer(session: Session, recipient: Session, text: string): SendReply {
    const problem = whyUnreachable(session, recipient, roleFactsOf(recipient));
    if (problem !== null) return refusal(409, problem);
    const limit = channels.checkAgentSend(session, recipient.id, text);
    if (!limit.ok) return refusal(429, limit.reason);
    const reply = await peers.post(recipient, `${session.name} (${session.id}): ${text}`);
    if (!reply.body.ok) limit.refund();
    return reply;
  }

  async function sendToAnySession(
    session: Session,
    target: string,
    text: string,
    capturedParentId: string | undefined,
    capturedContract: ReturnType<AgentApiRuntime['childRecord']['outputContractOf']>,
  ): SendReply {
    if (!text) return refusal(400, 'send needs text, for example glimmervoid send --to <session> I am editing server/api.ts');
    const wanted = resolveTarget(liveSessionRows(), target);
    if (!wanted.ok) return refusal(404, wanted.error);
    const owned = channels.findChildOf(session, wanted.id);
    if (owned.ok) return sendToChild(session, [owned.channel.childId, text]);
    if (channels.findSiblingOf(session, wanted.id).ok) return sendToSibling(session, wanted.id, text);
    const placed = placedChildren.liveRows().find(({ id }) => id === wanted.id);
    if (placed) return refusal(409, `${placed.name} runs on another machine, where only its own parent can message it`);
    const recipient = listBoardSessions().find(({ id }) => id === wanted.id);
    if (!recipient) return refusal(404, `no live session is called ${target}; glimmervoid sessions lists them`);
    if (recipient.id === parentIdOf(session) || (capturedParentId !== undefined && recipient.id === capturedParentId)) {
      return sendToParent(session, recipient.id, text, capturedContract);
    }
    return sendToPeer(session, recipient, text);
  }

  async function send(session: Session, request: AgentSendRequest): SendReply {
    const isChildTarget = request.to === undefined && (!channelsByChildId.has(session.id) || channels.findChildOf(session, request.words?.[0] ?? '').ok);
    const capturedParentId = parentIdOf(session);
    const capturedContract = isChildTarget ? null : runtime.childRecord.outputContractOf(session.id);
    const resolved = await resolveSendWords(session, request, isChildTarget, runtime);
    if (!resolved.ok) return refusal(resolved.status, resolved.error);
    if (capturedParentId !== undefined && runtime.agentSessions.get(session.id) !== session) {
      return refusal(409, 'this spawned session has ended');
    }
    if (request.to !== undefined) return sendToAnySession(session, request.to.trim(), resolved.words.join(' ').trim(), capturedParentId, capturedContract);
    if (isChildTarget) return sendToChild(session, resolved.words);
    return sendToParent(session, parentIdOf(session) ?? capturedParentId, resolved.words.join(' '), capturedContract);
  }

  return { send };
}

export { createAgentSends };
