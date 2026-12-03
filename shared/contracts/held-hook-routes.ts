import { ASK_USER_QUESTION_TOOL_NAME, CONVERSATION_PERMISSION_HOOK_EVENT } from './session.ts';
import { EXIT_PLAN_MODE_TOOL_NAME, PLAN_GATE_HOOK_EVENT } from './plan-gate.ts';

export const HELD_HOOK_ROUTES = [
  { route: CONVERSATION_PERMISSION_HOOK_EVENT, matcher: ASK_USER_QUESTION_TOOL_NAME },
  { route: PLAN_GATE_HOOK_EVENT, matcher: EXIT_PLAN_MODE_TOOL_NAME },
] as const;

export type HeldHookRoute = (typeof HELD_HOOK_ROUTES)[number]['route'];

export function isHeldHookRoute(event: string): event is HeldHookRoute {
  return HELD_HOOK_ROUTES.some((entry) => entry.route === event);
}
