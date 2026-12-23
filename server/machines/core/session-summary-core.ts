import crypto from 'node:crypto';
import path from 'node:path';

import type { SessionSummary } from '../../../shared/contracts/machines.ts';
import type { ParentLink } from '../../../shared/contracts/session.ts';
import { ownerIdOf } from '../../../shared/parent-link.ts';
import { STATES } from '../../../shared/states.ts';

const PROJECT_KEY_LENGTH = 16;

interface SummarizedSession {
  id: string;
  name: string;
  path: string;
  agentId: string;
  state: SessionSummary['state'];
  attentionOwner: string;
  unseenOutcome: SessionSummary['unseenOutcome'];
  taskTitle: string | null;
  parent: ParentLink | null;
}

function summaryOfSession(session: SummarizedSession, lastWorkedAt: number | null): SessionSummary {
  return {
    id: session.id,
    name: session.name,
    projectKey: crypto.createHash('sha256').update(session.path).digest('hex').slice(0, PROJECT_KEY_LENGTH),
    projectName: path.basename(session.path),
    agent: session.agentId,
    state: session.state,
    needsOperator: session.attentionOwner === 'operator' && session.state === STATES.WAITING,
    unseenOutcome: session.unseenOutcome,
    taskTitle: session.taskTitle,
    lastWorkedAt,
    parentSessionId: ownerIdOf(session.parent),
  };
}

interface ChangedRows {
  changed: SessionSummary[];
  removedIds: string[];
}

function createSentRows() {
  const sentSummaryBySessionId = new Map<string, string>();
  const changedSessionIds = new Set<string>();

  return {
    noteChanged: (sessionId: string): void => { changedSessionIds.add(sessionId); },
    forgetSent: (): void => sentSummaryBySessionId.clear(),
    takeChanged: (summaries: readonly SessionSummary[]): ChangedRows => {
      const summaryById = new Map(summaries.map((summary) => [summary.id, summary]));
      const changed = [...changedSessionIds].flatMap((sessionId) => summaryById.get(sessionId) ?? [])
        .filter((summary) => sentSummaryBySessionId.get(summary.id) !== JSON.stringify(summary));
      const removedIds = [...changedSessionIds].filter((sessionId) => !summaryById.has(sessionId));
      for (const summary of changed) sentSummaryBySessionId.set(summary.id, JSON.stringify(summary));
      for (const sessionId of removedIds) sentSummaryBySessionId.delete(sessionId);
      changedSessionIds.clear();
      return { changed, removedIds };
    },
  };
}

export { createSentRows, summaryOfSession };
