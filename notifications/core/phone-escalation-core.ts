type PhoneEscalationDecision =
  | { action: 'escalate' }
  | { action: 'seen' }
  | { action: 'wait'; delayMs: number };

interface OperatorActivity {
  activeSinceMs: number;
  lastMs: number;
}

interface PhoneEscalationInput {
  pendingSinceMs: number;
  operatorActivity: OperatorActivity | null;
  nowMs: number;
  phoneEscalationMs: number;
}

function continueOperatorActivity(activity: OperatorActivity | null, nowMs: number, phoneEscalationMs: number): OperatorActivity {
  const hasPaused = activity === null || nowMs - activity.lastMs >= phoneEscalationMs;
  return { activeSinceMs: hasPaused ? nowMs : activity.activeSinceMs, lastMs: nowMs };
}

function decidePhoneEscalation({
  pendingSinceMs,
  operatorActivity,
  nowMs,
  phoneEscalationMs,
}: PhoneEscalationInput): PhoneEscalationDecision {
  if (operatorActivity === null || operatorActivity.lastMs < pendingSinceMs) return { action: 'escalate' };
  const operatorIdleMs = nowMs - operatorActivity.lastMs;
  if (operatorIdleMs >= phoneEscalationMs) return { action: 'escalate' };
  const hasTypedSinceTheWait = operatorActivity.activeSinceMs < pendingSinceMs + phoneEscalationMs;
  const seenCountsFromMs = hasTypedSinceTheWait ? pendingSinceMs : operatorActivity.activeSinceMs;
  if (operatorActivity.lastMs >= seenCountsFromMs + phoneEscalationMs) return { action: 'seen' };
  return { action: 'wait', delayMs: phoneEscalationMs - operatorIdleMs };
}

export { continueOperatorActivity, decidePhoneEscalation };
export type { OperatorActivity };
