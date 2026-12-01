import { ConversationAnswers, UsageLimit, type ConversationApproval } from '#shared/contracts/session.ts';
import { parseJsonOrNull } from '#shared/coerce.ts';
import type { PlanGate } from '#shared/contracts/plan-gate.ts';
import { agentLabel } from '../arena/lineup-core.ts';
import type { sendControlMsg } from '../control-ws.ts';
import { openSwitchAccountDialog } from '../session-card/card-account.ts';
import { sessionUIs } from '../session-card/card-registry.ts';
import { readCardDraft, restoreCardDraft } from './chat-card-drafts.ts';
import type { CardDraft } from './chat-card-drafts.ts';
import type { ChatCard, ChatPart, PlanVerdict } from './chat-part.ts';
import wakeAtLimitResetAction from '../state/actions/wake-at-limit-reset.ts';
import type { ActionFailure } from '../state/define-action.ts';

export interface ChatWaitsView {
  readonly element: HTMLElement;
  upsert(parts: readonly ChatPart[], arrivingIds?: ReadonlySet<string>): void;
  remove(partIds: readonly string[]): void;
}

type PlanCard = Extract<ChatCard, { cardType: 'plan' }>;

interface ShownApproval {
  approval: ConversationApproval;
  cards: ChatCard[];
  answers: ReadonlyMap<string, string>;
}

interface ApprovalStep {
  message: Record<string, unknown> | null;
  resolvedCards: ChatCard[];
  answers: ReadonlyMap<string, string>;
}

interface ChatWaitsOptions {
  sessionId: string;
  view: () => ChatWaitsView;
  getApproval: () => ConversationApproval | null;
  getPlanGate: () => PlanGate | null;
  showFailure: (failureText: string | null) => void;
  sendOrFail: (message: Parameters<typeof sendControlMsg>[0], takeBack: () => void) => boolean;
}

interface ChatWaits {
  sync(): void;
  clearApproval(): void;
  answerCard(cardId: string, action: string, value: string): void;
}

const WAKE_NOT_SET_TEXT = 'The wake at reset was not set.';
const NO_ARRIVING_PARTS: ReadonlySet<string> = new Set();

const PLAN_VERDICT_BY_ACTION: Readonly<Record<string, PlanVerdict>> = { 'plan-approve': 'approve', 'plan-reject': 'reject' };
const PLAN_VERDICT_BY_STATUS: Readonly<Record<PlanGate['status'], PlanVerdict | null>> = { pending: null, approved: 'approve', rejected: 'reject' };

function cardPartOf(card: ChatCard): ChatPart {
  return { kind: 'card', id: card.cardId, card };
}

function shownApprovalOf(approval: ConversationApproval): ShownApproval {
  return { approval, cards: approvalCardsOf(approval), answers: new Map() };
}

function dismissedQuestionsStep(sessionId: string, shown: ShownApproval): ApprovalStep {
  const resolvedCards = shown.cards.flatMap((card): ChatCard[] => card.cardType === 'question' ? [{ ...card, resolution: { isDismissed: true } }] : []);
  return { message: { type: 'decide-approval', id: sessionId, approvalRequestId: shown.approval.requestId, decision: 'deny' }, resolvedCards, answers: new Map() };
}

function reopenedQuestionStep(shown: ShownApproval, card: ChatCard): ApprovalStep | null {
  if (card.cardType !== 'question' || card.resolution === null || !('canChange' in card.resolution)) return null;
  const answers = new Map(shown.answers);
  answers.delete(card.data.question);
  return { message: null, resolvedCards: [{ ...card, resolution: null }], answers };
}

function answeredQuestionsStep(sessionId: string, shown: ShownApproval, card: Extract<ChatCard, { cardType: 'question' }>, value: string): ApprovalStep {
  const answers = new Map(shown.answers).set(card.data.question, value);
  if (answers.size < shown.cards.length) return { message: null, resolvedCards: [{ ...card, resolution: { answer: value, canChange: true } }], answers };
  const resolvedCards = shown.cards.flatMap((shownCard): ChatCard[] => shownCard.cardType === 'question' ? [{ ...shownCard, resolution: { answer: answers.get(shownCard.data.question) ?? value } }] : []);
  return { message: { type: 'answer-approval', id: sessionId, approvalRequestId: shown.approval.requestId, answers: Object.fromEntries(answers) }, resolvedCards, answers };
}

function elicitationStepOf(sessionId: string, shown: ShownApproval, card: Extract<ChatCard, { cardType: 'elicitation' }>, action: string, value: string): ApprovalStep | null {
  const approvalRequestId = shown.approval.requestId;
  if (action === 'elicitation-decline') return { message: { type: 'decide-approval', id: sessionId, approvalRequestId, decision: 'deny' }, resolvedCards: [{ ...card, resolution: { action: 'decline' } }], answers: shown.answers };
  if (action === 'elicitation-done') return { message: { type: 'decide-approval', id: sessionId, approvalRequestId, decision: 'allow' }, resolvedCards: [{ ...card, resolution: { action: 'accept' } }], answers: shown.answers };
  if (action !== 'elicitation-submit') return null;
  const answers = ConversationAnswers.safeParse(parseJsonOrNull(value));
  if (!answers.success) return null;
  return { message: { type: 'answer-approval', id: sessionId, approvalRequestId, answers: answers.data }, resolvedCards: [{ ...card, resolution: { action: 'accept' } }], answers: shown.answers };
}

function approvalStepOf(sessionId: string, shown: ShownApproval, cardId: string, action: string, value: string): ApprovalStep | null {
  const card = shown.cards.find((shownCard) => shownCard.cardId === cardId);
  if (card && action === 'change') return reopenedQuestionStep(shown, card);
  if (!card || card.resolution !== null) return null;
  const approvalRequestId = shown.approval.requestId;
  if (card.cardType === 'permission' && action === 'decide' && (value === 'allow' || value === 'deny')) {
    return { message: { type: 'decide-approval', id: sessionId, approvalRequestId, decision: value }, resolvedCards: [{ ...card, resolution: { decision: value } }], answers: shown.answers };
  }
  if (card.cardType === 'permission' && action === 'deny-with-message') {
    return { message: { type: 'decide-approval', id: sessionId, approvalRequestId, decision: 'deny', message: value }, resolvedCards: [{ ...card, resolution: { decision: 'deny', message: value } }], answers: shown.answers };
  }
  if (card.cardType === 'elicitation') return elicitationStepOf(sessionId, shown, card, action, value);
  if (card.cardType === 'question' && action === 'dismiss') return dismissedQuestionsStep(sessionId, shown);
  if (card.cardType !== 'question' || action !== 'answer') return null;
  return answeredQuestionsStep(sessionId, shown, card, value);
}

function isUnsentCard(card: ChatCard): boolean {
  return card.resolution === null || 'canChange' in card.resolution;
}

function withApprovalStep(shown: ShownApproval, step: ApprovalStep): ShownApproval {
  const resolvedById = new Map(step.resolvedCards.map((card) => [card.cardId, card]));
  return { ...shown, cards: shown.cards.map((card) => resolvedById.get(card.cardId) ?? card), answers: step.answers };
}

function approvalCardsOf(approval: ConversationApproval): ChatCard[] {
  const requestKey = `approval-${approval.requestId}`;
  if (approval.kind === 'elicitation') return approval.elicitation ? [{ cardType: 'elicitation', cardId: requestKey, data: approval.elicitation, resolution: null }] : [];
  if (approval.kind === 'permission') {
    const title = approval.toolName ? `Allow ${approval.toolName}?` : 'Allow this tool?';
    return [{ cardType: 'permission', cardId: requestKey, data: { title, detail: approval.summary }, resolution: null }];
  }
  const questions = approval.questions ?? [];
  const isStacked = questions.length > 1;
  return questions.map((question, index) => ({
    cardType: 'question',
    cardId: `${requestKey}-${index}`,
    data: { question: question.question, detail: question.header, ...(isStacked ? { step: `${index + 1} of ${questions.length}` } : {}), ...(question.multiSelect ? { multiSelect: true as const } : {}), options: question.options.map((option) => ({ label: option.label, note: option.description, ...(option.preview ? { preview: option.preview } : {}) })) },
    resolution: null,
  }));
}

function usageLimitOfActionValue(value: string): UsageLimit | null {
  const parsed = UsageLimit.safeParse(JSON.parse(value));
  return parsed.success ? parsed.data : null;
}

export function createChatWaits(options: ChatWaitsOptions): ChatWaits {
  const { sessionId, view, getApproval, getPlanGate, showFailure, sendOrFail } = options;
  let shownApproval: ShownApproval | null = null;
  let planCard: PlanCard | null = null;
  let planCardSerial = 0;
  let isAwaitingPlanDecisionEcho = false;
  const cardIdsSettingLimitWake = new Set<string>();

  const settleShownApproval = () => {
    if (!shownApproval) return;
    const unsent = shownApproval.cards.filter(isUnsentCard).map((card) => card.cardId);
    view().remove(unsent);
    shownApproval = null;
  };

  const showPlanCard = (card: PlanCard, arrivingIds: ReadonlySet<string>) => {
    planCard = card;
    view().upsert([cardPartOf(card)], arrivingIds);
  };

  const syncPlanCard = (planGate: PlanGate | null) => {
    if (planGate === null) {
      if (planCard?.resolution === null) view().remove([planCard.cardId]);
      planCard = null;
      isAwaitingPlanDecisionEcho = false;
      return;
    }
    const verdict = PLAN_VERDICT_BY_STATUS[planGate.status];
    if (verdict !== null) {
      isAwaitingPlanDecisionEcho = false;
      if (planCard?.resolution !== null || planCard.data.planText !== planGate.planText) return;
      showPlanCard({ ...planCard, resolution: { decision: verdict, feedback: planGate.feedback } }, NO_ARRIVING_PARTS);
      return;
    }
    if (isAwaitingPlanDecisionEcho) return;
    if (planCard?.resolution === null && planCard.data.planText === planGate.planText) return;
    if (planCard?.resolution === null) view().remove([planCard.cardId]);
    planCardSerial += 1;
    const agent = sessionUIs.get(sessionId)?.agent ?? null;
    const cardId = `plan-${planCardSerial}`;
    showPlanCard({ cardType: 'plan', cardId, data: { agentName: agent === null ? 'The agent' : agentLabel(agent), planText: planGate.planText, isPlanTruncated: planGate.isPlanTruncated }, resolution: null }, new Set([cardId]));
  };

  const decidePlan = (cardId: string, verdict: PlanVerdict, feedback: string) => {
    if (planCard?.cardId !== cardId || planCard.resolution !== null) return;
    const openCard = planCard;
    const decidedCard: PlanCard = { ...openCard, resolution: { decision: verdict, feedback: feedback.length > 0 ? feedback : null } };
    const draft = readCardDraft(view().element, cardId);
    const takeBack = () => {
      if (planCard !== decidedCard) {
        view().remove([cardId]);
        return;
      }
      isAwaitingPlanDecisionEcho = false;
      const planGate = getPlanGate();
      if (planGate?.planText !== openCard.data.planText || planGate.isPlanTruncated !== openCard.data.isPlanTruncated) {
        view().remove([cardId]);
        planCard = null;
        syncPlanCard(planGate);
        return;
      }
      showPlanCard(openCard, NO_ARRIVING_PARTS);
      syncPlanCard(planGate);
      restoreCardDraft(view().element, draft);
    };
    if (!sendOrFail({ type: 'plan-decision', id: sessionId, decision: verdict, ...(feedback.length > 0 ? { feedback } : {}) }, takeBack)) return;
    isAwaitingPlanDecisionEcho = true;
    showPlanCard(decidedCard, NO_ARRIVING_PARTS);
  };

  const sync = () => {
    const approval = getApproval();
    if (shownApproval && shownApproval.approval.requestId !== approval?.requestId) settleShownApproval();
    if (approval && !shownApproval) {
      shownApproval = shownApprovalOf(approval);
      view().upsert(shownApproval.cards.map(cardPartOf));
    }
    const planGate = getPlanGate();
    syncPlanCard(planGate);
  };

  const takeBackStep = (before: ShownApproval, after: ShownApproval, drafts: readonly CardDraft[]) => {
    if (getApproval()?.requestId !== before.approval.requestId) {
      view().remove(before.cards.map((card) => card.cardId));
      if (shownApproval === after) shownApproval = null;
      return;
    }
    if (shownApproval === after) {
      shownApproval = before;
      view().upsert(before.cards.map(cardPartOf));
    }
    for (const draft of drafts) restoreCardDraft(view().element, draft);
  };

  const applyStep = (step: ApprovalStep | null) => {
    if (!shownApproval || step === null) return;
    const before = shownApproval;
    const after = withApprovalStep(before, step);
    const drafts = before.cards.map((card) => readCardDraft(view().element, card.cardId));
    if (step.message !== null && !sendOrFail(step.message, () => takeBackStep(before, after, drafts))) return;
    shownApproval = after;
    view().upsert(step.resolvedCards.map(cardPartOf));
  };

  const continueAtLimitReset = (cardId: string, value: string) => {
    const usageLimit = usageLimitOfActionValue(value);
    if (usageLimit === null || cardIdsSettingLimitWake.has(cardId)) return;
    cardIdsSettingLimitWake.add(cardId);
    const describeFailure = (failure: ActionFailure): string => {
      const reply = failure.refusedReply;
      if (reply === null) return failure.cause;
      return reply.type === 'wake-at-limit-reset-result' ? reply.error ?? WAKE_NOT_SET_TEXT : WAKE_NOT_SET_TEXT;
    };
    void wakeAtLimitResetAction({ id: sessionId, describeFailure }).then((outcome) => {
      cardIdsSettingLimitWake.delete(cardId);
      if (!outcome.ok) {
        showFailure(describeFailure(outcome));
        return;
      }
      view().upsert([cardPartOf({ cardType: 'usage-limit', cardId, data: usageLimit, resolution: { isContinuingAtReset: true } })]);
    });
  };

  const answerCard = (cardId: string, action: string, value: string) => {
    const planVerdict = PLAN_VERDICT_BY_ACTION[action];
    if (planVerdict !== undefined) {
      decidePlan(cardId, planVerdict, value);
      return;
    }
    if (action === 'switch-account') {
      openSwitchAccountDialog(sessionId);
      return;
    }
    if (action === 'continue-at-reset') {
      continueAtLimitReset(cardId, value);
      return;
    }
    if (!shownApproval) return;
    applyStep(approvalStepOf(sessionId, shownApproval, cardId, action, value));
  };

  return {
    sync,
    clearApproval: () => {
      shownApproval = null;
    },
    answerCard,
  };
}
