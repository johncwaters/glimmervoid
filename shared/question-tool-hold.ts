export const QUESTION_TOOL_HOLD_TIMEOUT_MS = 86_400_000;
export const CONVERSATION_PERMISSION_HOOK_EVENT = 'permissionrequest-conversation';
export const CONVERSATION_TOOL_RESULT_HOOK_EVENT = 'posttooluse-conversation';
export const HELD_RELAY_HOOK_EVENTS: ReadonlySet<string> = new Set([CONVERSATION_PERMISSION_HOOK_EVENT]);
