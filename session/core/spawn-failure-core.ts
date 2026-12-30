import { STATES } from "../../shared/states.ts";
import type { SessionState } from "../../shared/states.ts";

const SPAWN_FAILURE_TEXT_BY_REASON: Record<string, string> = {
  spawn_cwd_missing: "The session folder no longer exists. Re-add the session on a folder that exists.",
};
const SPAWN_FAILURE_FALLBACK_TEXT = "The agent could not be started. The server log has the cause.";

function describeSpawnFailure(detail: unknown): string {
  if (typeof detail !== "object" || detail === null) return SPAWN_FAILURE_FALLBACK_TEXT;
  if ("error" in detail && typeof detail.error === "string" && detail.error) return detail.error;
  const reason = "reason" in detail && typeof detail.reason === "string" ? detail.reason : "";
  return SPAWN_FAILURE_TEXT_BY_REASON[reason] ?? SPAWN_FAILURE_FALLBACK_TEXT;
}

interface FailureTransition {
  event: string;
  to: SessionState;
  detail: unknown;
  worktreeNotice: string | null;
}

export function failureReasonAfter(previousReason: string | null, { event, to, detail, worktreeNotice }: FailureTransition): string | null {
  if (event === "spawn_fail") return describeSpawnFailure(detail);
  if (event === "provision_blocked") return worktreeNotice;
  if (to === STATES.FAILED) return stopReasonOf(detail);
  return to === STATES.INITIALIZING || to === STATES.DORMANT ? null : previousReason;
}

function stopReasonOf(detail: unknown): string | null {
  if (typeof detail !== "object" || detail === null || !("error" in detail)) return null;
  return typeof detail.error === "string" && detail.error ? detail.error : null;
}
