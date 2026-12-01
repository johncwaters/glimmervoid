import type { ClaudeHookReply } from '../../session/core/claude-approval-core.ts';

export function permissionRequestDecisionOf(reply: ClaudeHookReply | null | undefined): Record<string, unknown> | null {
  return reply?.hookSpecificOutput.decision ?? null;
}
