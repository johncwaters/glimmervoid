import type { GlimmervoidConfig } from '../config/config-types.ts';

type SessionLists = Pick<GlimmervoidConfig, 'sessionOrder' | 'splitBoards' | 'splitShells' | 'boardsOffSessions'>;

export function configNamesSession(config: SessionLists, sessionId: string): boolean {
  return !!config.sessionOrder?.includes(sessionId)
    || !!config.splitBoards?.some((pair) => pair.sessionId === sessionId)
    || !!config.splitShells?.some((pair) => pair.sessionId === sessionId || pair.shellId === sessionId)
    || !!config.boardsOffSessions?.includes(sessionId);
}

export function configWithoutSession(config: SessionLists, sessionId: string): SessionLists {
  return {
    sessionOrder: config.sessionOrder?.filter((id) => id !== sessionId),
    splitBoards: config.splitBoards?.filter((pair) => pair.sessionId !== sessionId),
    splitShells: config.splitShells?.filter((pair) => pair.sessionId !== sessionId && pair.shellId !== sessionId),
    boardsOffSessions: config.boardsOffSessions?.filter((id) => id !== sessionId),
  };
}
