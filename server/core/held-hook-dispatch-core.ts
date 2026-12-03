import { CONVERSATION_PERMISSION_HOOK_EVENT } from '../../shared/contracts/session.ts';
import { PLAN_GATE_HOOK_EVENT } from '../../shared/contracts/plan-gate.ts';
import { isHeldHookRoute, type HeldHookRoute } from '../../shared/contracts/held-hook-routes.ts';

export interface HoldingSession<Reply> {
  holdConversationPermission(payload: unknown, abandoned: AbortSignal): Promise<Reply | null> | null;
  holdPlanPermission(payload: unknown, abandoned: AbortSignal, isPlanGateOn: boolean): Promise<Reply | null> | null;
}

type HoldOpener = <Reply>(session: HoldingSession<Reply>, payload: unknown, abandoned: AbortSignal, isPlanGateOn: boolean) => Promise<Reply | null> | null;

export const HOLD_OPENER_BY_ROUTE: Readonly<Record<HeldHookRoute, HoldOpener>> = {
  [CONVERSATION_PERMISSION_HOOK_EVENT]: (session, payload, abandoned) => session.holdConversationPermission(payload, abandoned),
  [PLAN_GATE_HOOK_EVENT]: (session, payload, abandoned, isPlanGateOn) => session.holdPlanPermission(payload, abandoned, isPlanGateOn),
};

export function holdOpenerFor(event: string): HoldOpener | null {
  return isHeldHookRoute(event) ? HOLD_OPENER_BY_ROUTE[event] : null;
}
