import type { Session } from '../../session/sessions.ts';
import type { AgentAccountRow } from '../../shared/contracts/agent-account-limits.ts';
import { STATES, type SessionState } from '../../shared/states.ts';
import { ACCOUNTS_NOTE, accountLimitRows } from '../core/account-limits-core.ts';
import type { AgentReplyOf } from '../core/agent-api-core.ts';
import type { AgentApiRuntime } from './agent-api-context.ts';

type AccountLimitsRuntime = Pick<AgentApiRuntime, 'operatorState' | 'listAllSessions' | 'now'>;

function accountRowsFor(session: Session, { operatorState, listAllSessions, now }: AccountLimitsRuntime): AgentAccountRow[] {
  if (operatorState === null) return [];
  return accountLimitRows({
    ...operatorState.readAccounts(),
    limitedSessions: listAllSessions().filter((candidate) => candidate.isWaitingOnRateLimit || candidate._usageLimit !== null)
      .map((candidate) => ({ agent: candidate.agentId, accountId: candidate.accountIdInUse, resetsAtMs: candidate._usageLimit?.resetsAtMs ?? null, waitingSinceMs: candidate.stateSince })),
    caller: { agent: session.agentId, accountId: session.accountIdInUse },
    nowMs: now(),
  });
}

function accountsReply(session: Session, runtime: AccountLimitsRuntime): AgentReplyOf<'accounts'> {
  if (runtime.operatorState === null) return { status: 503, body: { ok: false, error: 'accounts are not available in this Glimmervoid' } };
  return { status: 200, body: { ok: true, accounts: accountRowsFor(session, runtime), note: ACCOUNTS_NOTE } };
}

function isAtUsageLimit(session: Session, state: SessionState, runtime: AccountLimitsRuntime): boolean {
  if (state === STATES.WAITING) return session.isWaitingOnRateLimit;
  if ((session._usageLimit?.resetsAtMs ?? 0) > runtime.now()) return true;
  return accountRowsFor(session, runtime).some(({ isCurrent, status }) => isCurrent && status === 'limited');
}

export { accountsReply, isAtUsageLimit };
