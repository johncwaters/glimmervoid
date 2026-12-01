import type { PlanDecision } from '#shared/contracts/plan-gate.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection, { applyApprovalDecisionReply } from '../collections/sessions.ts';
import { applyOptimisticApprovalDecision } from '../sessions-core.ts';

interface PlanDecisionInput {
  id: string;
  planId: string;
  decision: PlanDecision;
  feedback?: string;
  failureWords?: 'card';
}

const planDecisionAction = defineAction<PlanDecisionInput>({
  type: 'plan-decision',
  carryWindowMs: 0,
  payload: ({ id, planId, decision, feedback }) => (
    feedback === undefined
      ? { id, planId, decision }
      : { id, planId, decision, feedback }
  ),
  optimistic: ({ id, decision }, apply) => {
    if (decision === 'terminal') return;
    apply(sessionsCollection, (draft) => {
      applyOptimisticApprovalDecision(draft, id);
    });
  },
  isReplyOk: (reply) => reply.type === 'session-action-result' && reply.ok,
  onReply: (reply, { id, decision }) => {
    if (decision !== 'terminal' && reply.type === 'session-action-result' && reply.ok) {
      applyApprovalDecisionReply(reply, id);
    }
  },
  noticeSource: 'Plan',
  rollbackNotice: (error, input, failure) => {
    const detail = error instanceof Error ? error.message : String(error);
    if (input.failureWords === 'card' && failure.refusedReply) return detail;
    return `Could not send plan decision: ${detail}`;
  },
});

export default planDecisionAction;
