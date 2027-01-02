import { clock } from '../../shared/clock.ts';
import type { Session } from '../../session/sessions.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';
import type { SpawnOutcome } from './agent-spawn.ts';

const SPAWN_FAILED_MESSAGE = 'could not spawn the session';

interface ChildStart {
  child: Session;
  spawnGate: AgentApiRuntime['spawnGate'];
  startDeadlineMs: number;
  announce: () => void;
  isParentAlive?: () => boolean;
  beforeStart?: () => Promise<boolean>;
}

async function checkOutThenStart({ child, spawnGate, startDeadlineMs, announce, isParentAlive = () => true, beforeStart }: ChildStart): Promise<unknown> {
  const checkoutStartedAtMs = clock.nowMs();
  if (!await child.worktreeLifecycle.provision({ timing: 'ahead-of-start' })) return 'blocked';
  const deadlineMs = startDeadlineMs + clock.nowMs() - checkoutStartedAtMs;
  const isStillWanted = () => !child._destroyed && isParentAlive() && clock.nowMs() < deadlineMs;
  return spawnGate.run(async () => {
    if (!isStillWanted()) return child._destroyed || !isParentAlive() ? 'gone' : 'outwaited';
    if (beforeStart && !await beforeStart()) return 'refused';
    if (!isStillWanted()) return child._destroyed || !isParentAlive() ? 'gone' : 'outwaited';
    announce();
    await child.start();
    return 'started';
  }, { claimant: child, isStillWanted, admissionTimeoutMs: Math.max(0, deadlineMs - clock.nowMs()) });
}

function describeStoppedStart({ worktreeNotice }: Session): [reason: string, outcome: SpawnOutcome] {
  if (!worktreeNotice) return ['the child never reached a live terminal', { ok: false, status: 500, error: SPAWN_FAILED_MESSAGE }];
  return [`the child was not started: ${worktreeNotice}`, { ok: false, status: 500, error: `the new session was not started: ${worktreeNotice}` }];
}

export { checkOutThenStart, describeStoppedStart, SPAWN_FAILED_MESSAGE };
