import { clock } from '../../shared/clock.ts';
import type { AgentAnswerRequest } from '../../shared/contracts/session.ts';
import { describeUnpushedCloseRefusal } from '../core/agent-api-core.ts';
import type { AgentRefusalReply, AgentReplyOf } from '../core/agent-api-core.ts';
import type { AgentChannel } from '../core/child-channel-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';

type ChildAnswer = AgentAnswerRequest extends infer Request ? (Request extends unknown ? Omit<Request, 'child'> : never) : never;

function refusal(status: number, error: string): AgentRefusalReply {
  return { status, body: { ok: false, error } };
}

function createChildRequests({ agentSessions, childIdsToDiscard }: AgentApiRuntime, { liveSessionOf, noteEndCause, post }: ChildChannels) {
  function sendToLiveChild({ childId, childName }: AgentChannel, text: string): AgentReplyOf<'send'> {
    if (!liveSessionOf(childId)) return refusal(409, `${childName} has ended, so nothing was sent`);
    post(childId, 'toChild', { author: 'parent', text, at: clock.nowMs(), wakes: true });
    return { status: 200, body: { ok: true } };
  }

  function answerChild({ childId, childName }: AgentChannel, request: ChildAnswer): AgentReplyOf<'answer'> {
    const child = liveSessionOf(childId);
    if (!child) return refusal(409, `${childName} has already ended`);
    const approval = child._conversationApproval;
    if (approval?.kind !== 'question') return refusal(409, `${childName} has no held question`);
    if (approval.requestId !== request.ask) return refusal(409, `${childName} no longer holds ask ${request.ask}; read again for the question it holds now`);
    if ('toOperator' in request) {
      if (typeof approval.requestId !== 'string' || !child.releaseQuestionHold(approval.requestId)) return refusal(409, 'the question is no longer held');
      return { status: 200, body: { ok: true } };
    }
    if (approval.isSummaryTruncated) return refusal(409, `${childName}'s question cannot be answered here, being too large or having two options with the same label; pass it to the operator with session answer, child ${childId}, ask ${request.ask} and toOperator set`);
    if (!child.answerConversationApproval(approval.requestId, request.answers)) {
      const expectedQuestions = (approval.questions ?? []).map((question) => question.question);
      return refusal(409, `answers must match the expected question texts: ${JSON.stringify(expectedQuestions)}`);
    }
    return { status: 200, body: { ok: true } };
  }

  async function closeChild({ childId, childName }: AgentChannel, discard: boolean): Promise<AgentReplyOf<'close'>> {
    const child = agentSessions.get(childId);
    const alreadyEnded = refusal(409, `${childName} has already ended`);
    if (!child) return alreadyEnded;
    const worktree = child.getWorktreeCarry();
    if (!discard && worktree && await child.hasUnmergedWork()) return refusal(409, describeUnpushedCloseRefusal(childName, childId, worktree));
    if (agentSessions.get(childId) !== child) return alreadyEnded;
    if (discard) childIdsToDiscard.add(childId);
    noteEndCause(childId, 'parent-closed');
    child.destroy();
    return { status: 200, body: { ok: true, closed: childId } };
  }

  return { answerChild, closeChild, sendToLiveChild };
}

type ChildRequests = ReturnType<typeof createChildRequests>;

export { createChildRequests, refusal };
export type { ChildAnswer, ChildRequests };
