import type { QuestionHoldReply } from '../../session/core/claude-approval-core.ts';

export function permissionRequestDecisionOf(reply: QuestionHoldReply | null | undefined): Record<string, unknown> | null {
  if (!reply || !('hookSpecificOutput' in reply) || reply.hookSpecificOutput.hookEventName !== 'PermissionRequest') return null;
  return reply.hookSpecificOutput.decision;
}
