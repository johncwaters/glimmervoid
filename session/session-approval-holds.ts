import { randomUUID } from "node:crypto";
import { ASK_USER_QUESTION_TOOL_NAME } from "../shared/contracts/session.ts";
import type { ConversationAnswers, ConversationApproval, PermissionDecision } from "../shared/contracts/session.ts";
import { claudeAnswerReply, claudeApprovalFor, isHoldReleasedByHookEvent, parseClaudePermissionRequest, questionDismissedReply } from "./core/claude-approval-core.ts";
import type { ClaudeHookReply, ClaudePermissionRequest } from "./core/claude-approval-core.ts";
import type { PlanDecision, PlanGate } from "../shared/contracts/plan-gate.ts";
import { claudePlanDecisionReply, isExitPlanModeTool, nextPlanGate, planTextOfToolInput, shouldClearPlanGate } from "./core/plan-gate-core.ts";
import type { PlanGateEvent } from "./core/plan-gate-core.ts";

interface ChatHoldKind<Reply> {
  toAnswers(approval: ConversationApproval, answers: ConversationAnswers): Reply | null;
  toDecision(approval: ConversationApproval, decision: PermissionDecision, denyMessage: string | null): Reply | null;
  isReleasedBy(event: string, payload: Record<string, unknown>): boolean;
  didDismissQuestion(): void;
}

interface DriverAskHoldOptions {
  onHeldForOperator?: () => void;
}

interface DriverAskReplies<Reply> {
  toAnswers(answers: ConversationAnswers): Reply | null;
  toDecision(decision: PermissionDecision): Reply | null;
}

interface ClaudeApprovalHold {
  request: ClaudePermissionRequest;
  approval: ConversationApproval;
  isReleasedBy(event: string, payload: Record<string, unknown>): boolean;
  settleWithAnswers(answers: ConversationAnswers): boolean;
  settleWithDecision(decision: PermissionDecision, denyMessage: string | null): boolean;
  didDismissQuestion(): void;
  release(): void;
}

interface ApprovalPort {
  emit: (event: string, detail: Record<string, unknown>) => void;
  noteQuestionDismissed: () => void;
}

interface SessionApprovalHoldsOptions {
  agentId: string;
  holdsQuestionsForParent: boolean;
  port: ApprovalPort;
}

const DRIVER_ASK_TOOL_NAME = "driver-ask";

interface PlanHold {
  request: ClaudePermissionRequest;
  resolve: (reply: ClaudeHookReply | null) => void;
}

interface SessionApprovalHolds {
  readonly conversationApproval: ConversationApproval | null;
  readonly planGate: PlanGate | null;
  holdPlan(payload: unknown, abandoned: AbortSignal, isPlanGateOn: boolean): Promise<ClaudeHookReply | null> | null;
  proposePlan(planText: string): void;
  decidePlan(planId: string, decision: PlanDecision, feedback: string | null): { ok: true; isHeld: boolean } | { ok: false; reason: string };
  hold(payload: unknown, abandoned: AbortSignal): Promise<ClaudeHookReply | null> | null;
  holdDriverAsk<Reply>(approvalFor: (requestId: string) => ConversationApproval, replies: DriverAskReplies<Reply>, abandoned: AbortSignal, options?: DriverAskHoldOptions): Promise<Reply | null>;
  releaseAfterHookEvent(event: string, payload: Record<string, unknown>): void;
  releaseAll(): void;
  answer(requestId: number | string, answers: ConversationAnswers): boolean;
  decide(requestId: number | string, decision: PermissionDecision, denyMessage: string | null): boolean;
  release(requestId: string): boolean;
}

function createSessionApprovalHolds({ agentId, holdsQuestionsForParent, port }: SessionApprovalHoldsOptions): SessionApprovalHolds {
  let conversationApproval: ConversationApproval | null = null;
  let holds: ClaudeApprovalHold[] = [];
  let nextApprovalNumber = 1;
  let planGate: PlanGate | null = null;
  let planHold: PlanHold | null = null;

  function applyPlanEvent(event: PlanGateEvent): void {
    const next = nextPlanGate(planGate, event);
    if (next === planGate) return;
    planGate = next;
    port.emit("plan-gate-change", { planGate });
  }

  function releasePlanHold(): void {
    const released = planHold;
    if (released === null) return;
    planHold = null;
    applyPlanEvent({ kind: "cleared" });
    released.resolve(null);
  }

  function holdPlan(payload: unknown, abandoned: AbortSignal, isPlanGateOn: boolean): Promise<ClaudeHookReply | null> | null {
    if (agentId !== "claude-code") return null;
    if (!isPlanGateOn) return null;
    const request = parseClaudePermissionRequest(payload);
    if (!request || !isExitPlanModeTool(request.toolName) || request.agentKey !== "") return null;
    releasePlanHold();
    proposePlan(planTextOfToolInput(request.toolInput));
    return new Promise((resolve) => {
      const hold: PlanHold = { request, resolve };
      planHold = hold;
      abandoned.addEventListener("abort", () => {
        if (planHold !== hold) return;
        planHold = null;
        applyPlanEvent({ kind: "cleared" });
        resolve(null);
      }, { once: true });
    });
  }

  function proposePlan(planText: string): void {
    applyPlanEvent({ kind: "plan-proposed", planId: randomUUID(), planText });
  }

  function decidePlan(planId: string, decision: PlanDecision, feedback: string | null): { ok: true; isHeld: boolean } | { ok: false; reason: string } {
    if (planGate?.status !== "pending") return { ok: false, reason: "no plan is waiting for a decision" };
    if (planGate.planId !== planId) return { ok: false, reason: "another plan is waiting" };
    const hold = planHold;
    planHold = null;
    if (decision === "terminal") {
      applyPlanEvent({ kind: "cleared" });
      hold?.resolve(null);
      return { ok: true, isHeld: hold !== null };
    }
    applyPlanEvent({ kind: "decided", decision, feedback });
    hold?.resolve(claudePlanDecisionReply(decision, planGate?.feedback ?? null));
    return { ok: true, isHeld: hold !== null };
  }

  function setConversationApproval(approval: ConversationApproval | null): void {
    conversationApproval = approval;
    emitConversationChange();
  }

  function emitConversationChange(): void {
    port.emit("conversation-change", { conversationApproval });
  }

  function hold(payload: unknown, abandoned: AbortSignal): Promise<ClaudeHookReply | null> | null {
    const request = parseClaudePermissionRequest(payload);
    if (request?.toolName !== ASK_USER_QUESTION_TOOL_NAME) return null;
    return holdQuestion(request, abandoned);
  }

  function holdQuestion(request: ClaudePermissionRequest, abandoned: AbortSignal): Promise<ClaudeHookReply | null> | null {
    if (agentId !== "claude-code") return null;
    if (!holdsQuestionsForParent) return null;
    return holdForChat(request, (requestId) => claudeApprovalFor(request, requestId), abandoned, claudeRepliesFor(request));
  }

  function claudeRepliesFor(request: ClaudePermissionRequest): ChatHoldKind<ClaudeHookReply> {
    return {
      toAnswers: (approval, answers) => claudeAnswerReply(request, approval, answers),
      toDecision: (_approval, decision) => (decision === "deny" ? questionDismissedReply() : null),
      isReleasedBy: (event, payload) => isHoldReleasedByHookEvent(request, event, payload),
      didDismissQuestion: port.noteQuestionDismissed,
    };
  }

  function holdDriverAsk<Reply>(
    approvalFor: (requestId: string) => ConversationApproval,
    replies: DriverAskReplies<Reply>,
    abandoned: AbortSignal,
    options?: DriverAskHoldOptions,
  ): Promise<Reply | null> {
    const holdInChat = (): Promise<Reply | null> => {
      options?.onHeldForOperator?.();
      if (abandoned.aborted) return Promise.resolve(null);
      const request: ClaudePermissionRequest = { toolName: DRIVER_ASK_TOOL_NAME, toolInput: {}, agentKey: `${DRIVER_ASK_TOOL_NAME}-${nextApprovalNumber}` };
      return holdForChat(request, approvalFor, abandoned, {
        toAnswers: (_approval, answers) => replies.toAnswers(answers),
        toDecision: (_approval, decision) => replies.toDecision(decision),
        isReleasedBy: () => false,
        didDismissQuestion: () => {},
      });
    };
    return holdInChat();
  }

  function holdForChat<Reply>(request: ClaudePermissionRequest, approvalFor: (requestId: string) => ConversationApproval, abandoned: AbortSignal, replies: ChatHoldKind<Reply>): Promise<Reply | null> {
    releaseHolds((hold) => hold.request.agentKey === request.agentKey);
    const requestId = randomUUID();
    nextApprovalNumber += 1;
    return new Promise<Reply | null>((resolve) => {
      const approval = approvalFor(requestId);
      const settleWith = (reply: Reply | null): boolean => {
        if (reply === null) return false;
        resolve(reply);
        return true;
      };
      const hold: ClaudeApprovalHold = {
        request,
        approval,
        isReleasedBy: replies.isReleasedBy,
        settleWithAnswers: (answers) => settleWith(replies.toAnswers(approval, answers)),
        settleWithDecision: (decision, denyMessage) => settleWith(replies.toDecision(approval, decision, denyMessage)),
        didDismissQuestion: replies.didDismissQuestion,
        release: () => resolve(null),
      };
      holds.push(hold);
      abandoned.addEventListener("abort", () => releaseHolds((candidate) => candidate === hold), { once: true });
      showFirstApproval();
    });
  }

  function releaseAfterHookEvent(event: string, payload: Record<string, unknown>): void {
    const normalizedEvent = event.toLowerCase();
    if (planHold !== null && isHoldReleasedByHookEvent(planHold.request, event, payload)) releasePlanHold();
    if (shouldClearPlanGate(planGate, planHold !== null, normalizedEvent)) applyPlanEvent({ kind: "cleared" });
    if (holds.length === 0) return;
    releaseHolds((hold) => hold.isReleasedBy(event, payload));
  }

  function releaseHolds(isReleased: (hold: ClaudeApprovalHold) => boolean): void {
    const released = holds.filter(isReleased);
    if (released.length === 0) return;
    holds = holds.filter((hold) => !released.includes(hold));
    for (const hold of released) hold.release();
    showFirstApproval();
  }

  function showFirstApproval(): void {
    setConversationApproval(holds[0]?.approval ?? null);
  }

  function answer(requestId: number | string, answers: ConversationAnswers): boolean {
    const hold = holds.find((candidate) => candidate.approval.requestId === requestId);
    if (!hold) return false;
    if (!hold.settleWithAnswers(answers)) return false;
    holds = holds.filter((candidate) => candidate !== hold);
    showFirstApproval();
    return true;
  }

  function decide(requestId: number | string, decision: PermissionDecision, denyMessage: string | null): boolean {
    const hold = holds.find((candidate) => candidate.approval.requestId === requestId);
    if (!hold) return false;
    if (!hold.settleWithDecision(decision, denyMessage)) return false;
    holds = holds.filter((candidate) => candidate !== hold);
    showFirstApproval();
    if (hold.approval.kind === "question") hold.didDismissQuestion();
    return true;
  }

  function release(requestId: string): boolean {
    const hold = holds.find((candidate) => candidate.approval.requestId === requestId);
    if (!hold || hold.request.toolName === DRIVER_ASK_TOOL_NAME) return false;
    releaseHolds((candidate) => candidate === hold);
    return true;
  }

  function releaseAll(): void {
    releaseHolds(() => true);
    releasePlanHold();
    applyPlanEvent({ kind: "cleared" });
  }

  return {
    get conversationApproval() { return conversationApproval; },
    get planGate() { return planGate; },
    holdPlan,
    proposePlan,
    decidePlan,
    hold,
    holdDriverAsk,
    releaseAfterHookEvent,
    releaseAll,
    answer,
    decide,
    release,
  };
}

export { createSessionApprovalHolds };
export type { SessionApprovalHolds };
