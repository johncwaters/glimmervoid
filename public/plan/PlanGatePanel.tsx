import { Show, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { PlanDecision, PlanGate } from '#shared/contracts/plan-gate.ts';
import { PLAN_GATE_FEEDBACK_MAX_CHARS } from '#shared/contracts/plan-gate.ts';
import planDecisionAction from '../state/actions/plan-decision.ts';
import { findSessionUi } from '../session-card/card-registry.ts';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { parsePlanMarkdown } from './plan-markdown-core.ts';
import { PlanDocument } from './PlanRender.tsx';

const DECIDED_STATUS_TEXT: Readonly<Record<PlanGate['status'], string>> = {
  pending: 'Waiting for your decision.',
  approved: 'Approved.',
  rejected: 'Rejected. The agent is revising the plan.',
};

interface PlanGateHandle {
  planGate: ReturnType<typeof createSyncedSignal<PlanGate>>;
  isSubmitting: ReturnType<typeof createSyncedSignal<boolean>>;
}

const handlesByPanel = new WeakMap<HTMLElement, PlanGateHandle>();

function PlanGatePanel(props: { sessionId: string; handle: PlanGateHandle }): JSX.Element {
  let feedbackElement: HTMLTextAreaElement | undefined;
  const currentGate = () => props.handle.planGate.read();
  const blocks = createMemo(() => parsePlanMarkdown(currentGate().planText));
  const isPending = () => currentGate().status === 'pending';

  const decide = async (decision: PlanDecision): Promise<void> => {
    props.handle.isSubmitting.update(true);
    const trimmedFeedback = (feedbackElement?.value ?? '').trim();
    const outcome = await planDecisionAction({
      id: props.sessionId,
      planId: currentGate().planId,
      decision,
      failureWords: 'card',
      ...(trimmedFeedback.length > 0 ? { feedback: trimmedFeedback } : {}),
    });
    if (!outcome.ok) props.handle.isSubmitting.update(false);
  };

  return (
    <>
      <p class="plan-gate-heading">Proposed plan</p>
      <span class="plan-gate-status" role="status">{DECIDED_STATUS_TEXT[currentGate().status]}</span>
      <div class="plan-gate-body">
        <PlanDocument blocks={blocks()} />
        <Show when={currentGate().isPlanTruncated}>
          <p class="plan-gate-cut">The plan is longer than the card shows; read the rest in the terminal.</p>
        </Show>
      </div>
      <textarea
        ref={(element) => { feedbackElement = element; }}
        class="plan-gate-feedback"
        placeholder="Feedback for the agent (optional)"
        maxlength={PLAN_GATE_FEEDBACK_MAX_CHARS}
        rows={2}
        aria-label="Feedback for the agent"
        hidden={!isPending()}
      />
      <div class="plan-gate-actions" hidden={!isPending()}>
        <Button variant="primary" size="small" label="Approve" disabled={props.handle.isSubmitting.read()} onClick={() => { void decide('approve'); }} />
        <Button variant="secondary" size="small" label="Reject" disabled={props.handle.isSubmitting.read()} onClick={() => { void decide('reject'); }} />
        <Button variant="quiet" size="small" label="Answer in terminal" disabled={props.handle.isSubmitting.read()} onClick={() => { void decide('terminal'); }} />
      </div>
    </>
  );
}

function mountPlanGatePanel(sessionId: string, planGate: PlanGate): HTMLElement {
  const panel = document.createElement('section');
  panel.className = 'plan-gate-panel';
  panel.setAttribute('aria-label', 'Proposed plan');
  panel.dataset.planId = planGate.planId;
  const handle: PlanGateHandle = {
    planGate: createSyncedSignal(planGate),
    isSubmitting: createSyncedSignal(false),
  };
  handlesByPanel.set(panel, handle);
  mountIsland(panel, () => <PlanGatePanel sessionId={sessionId} handle={handle} />);
  return panel;
}

export function setSessionPlanGate(sessionId: string, planGate: PlanGate | null): void {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  const existingPanel = ui.card.querySelector<HTMLElement>(':scope > .plan-gate-panel');
  if (planGate === null) {
    existingPanel?.remove();
    return;
  }
  const existingHandle = existingPanel && existingPanel.dataset.planId === planGate.planId ? handlesByPanel.get(existingPanel) : undefined;
  if (existingHandle) {
    existingHandle.planGate.update(planGate);
    if (planGate.status === 'pending') existingHandle.isSubmitting.update(false);
    return;
  }
  existingPanel?.remove();
  ui.termWrap.before(mountPlanGatePanel(sessionId, planGate));
}
