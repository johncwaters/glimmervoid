import path from 'node:path';

import type { SessionSummary } from '../../../shared/contracts/machines.ts';
import { STATES } from '../../../shared/states.ts';

interface SummarizedSession {
  id: string;
  name: string;
  path: string;
  agentId: string;
  state: SessionSummary['state'];
  attentionOwner: string;
  unseenOutcome: SessionSummary['unseenOutcome'];
  taskTitle: string | null;
  parent: { sessionId: string } | null;
}

function summaryOfSession(session: SummarizedSession, lastWorkedAt: number | null): SessionSummary {
  return {
    id: session.id,
    name: session.name,
    projectName: path.basename(session.path),
    agent: session.agentId,
    state: session.state,
    needsOperator: session.attentionOwner === 'operator' && session.state === STATES.WAITING,
    unseenOutcome: session.unseenOutcome,
    taskTitle: session.taskTitle,
    lastWorkedAt,
    parentSessionId: session.parent?.sessionId ?? null,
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
