import { ManagerDecision } from '#shared/contracts/question-manager.ts';
import managerSeenAction from '../state/actions/manager-seen.ts';
import { answersAckSeq, passedOnReason, unseenAnswers } from '../attention-core.ts';
import { markStatusDirty } from '../status-paint.ts';
import { showSessionActionFailure } from './card-actions.ts';

const MANAGER_DECISIONS_KEPT = 200;
const managerDecisionsBySessionId = new Map<string, ManagerDecision[]>();
const managerSeenSeqBySessionId = new Map<string, number>();

export function managerDecisionsFor(sessionId: string): readonly ManagerDecision[] {
  return managerDecisionsBySessionId.get(sessionId) ?? [];
}

export function managerSeenSeqFor(sessionId: string): number {
  return managerSeenSeqBySessionId.get(sessionId) ?? 0;
}

export function unseenManagerAnswersFor(sessionId: string): ManagerDecision[] {
  return unseenAnswers(managerDecisionsFor(sessionId), managerSeenSeqFor(sessionId));
}

export function passedOnReasonFor(sessionId: string): string | null {
  return passedOnReason(managerDecisionsFor(sessionId), managerSeenSeqFor(sessionId));
}

export function seedManagerDecisions(sessionId: string, auditLog: readonly unknown[], managerSeenSeq: number) {
  const decisions = auditLog.flatMap((entry) => {
    const parsed = ManagerDecision.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  managerDecisionsBySessionId.set(sessionId, decisions.slice(-MANAGER_DECISIONS_KEPT));
  managerSeenSeqBySessionId.set(sessionId, managerSeenSeq);
}

export function addManagerDecision(sessionId: string, decision: ManagerDecision) {
  const decisions = managerDecisionsBySessionId.get(sessionId) ?? [];
  if ((decisions.at(-1)?.seq ?? 0) >= decision.seq) return;
  managerDecisionsBySessionId.set(sessionId, [...decisions, decision].slice(-MANAGER_DECISIONS_KEPT));
}

export function setManagerSeenSeq(sessionId: string, managerSeenSeq: number) {
  managerSeenSeqBySessionId.set(sessionId, managerSeenSeq);
}

export function forgetManagerRecords(sessionId: string) {
  managerDecisionsBySessionId.delete(sessionId);
  managerSeenSeqBySessionId.delete(sessionId);
}

export function markManagerAnswersSeen(sessionId: string, listedThroughSeq: number) {
  markManagerDecisionsSeen(sessionId, answersAckSeq(managerDecisionsFor(sessionId), managerSeenSeqFor(sessionId), listedThroughSeq));
}

export function markManagerDecisionsSeen(sessionId: string, throughSeq = managerDecisionsFor(sessionId).at(-1)?.seq ?? 0) {
  if (throughSeq <= managerSeenSeqFor(sessionId)) return;
  managerSeenSeqBySessionId.set(sessionId, throughSeq);
  void showSessionActionFailure(sessionId, managerSeenAction({ id: sessionId, throughSeq }));
  markStatusDirty(sessionId);
}
