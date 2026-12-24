import type { Express } from 'express';

import type { Session } from '../../session/sessions.ts';
import { MACHINE_SESSIONS_ROUTE, SESSION_REPLY_PATH_SUFFIX, SessionReplyRequest } from '../../shared/contracts/machines.ts';
import type { SessionReplyOutcome } from '../../shared/contracts/machines.ts';
import { replyToSession } from '../session-reply.ts';
import type { AnswerHome } from './linked-home-requests.ts';
import { crossingOutcomeOf } from './core/reply-crossing-core.ts';

interface SessionReplyRouteOptions {
  listSessions: () => Session[];
  answerHome: AnswerHome;
}

function mountSessionReplyRoute(app: Express, { listSessions, answerHome }: SessionReplyRouteOptions): void {
  app.post(`${MACHINE_SESSIONS_ROUTE}/:sessionId${SESSION_REPLY_PATH_SUFFIX}`, (request, response, next) => {
    answerHome(request, response, SessionReplyRequest, (_deviceId, reply) => {
      const session = listSessions().find(({ id }) => id === request.params.sessionId);
      const outcome: SessionReplyOutcome = session === undefined ? { kind: 'ended' } : crossingOutcomeOf(replyToSession(session, reply));
      return { status: 200, body: outcome };
    }).catch(next);
  });
}

export { mountSessionReplyRoute };
