import { decideOffDashboardChannel } from './telegram.ts';
import type { TelegramDecision } from './telegram.ts';
import type { NotificationContext } from '../notification-manager.ts';
import type { WebPushNotice } from '../../shared/contracts/web-push.ts';
import { sessionHash } from '../../shared/session-link.ts';

interface WebPushChannelDeps {
  hasSubscriber: () => boolean;
  deliver: (notice: WebPushNotice) => Promise<void>;
  getConnectionCount: () => number;
  getActiveAgentCount: (sessionId: string) => number;
  getSessionName: (sessionId: string) => string | undefined;
}

function createWebPushChannel({ hasSubscriber, deliver, getConnectionCount, getActiveAgentCount, getSessionName }: WebPushChannelDeps) {
  return function webPushChannel(sessionId: string, category: string, message: string, context?: Partial<NotificationContext>): TelegramDecision {
    const decision = decideOffDashboardChannel({
      isConfigured: hasSubscriber(),
      connectionCount: getConnectionCount(),
      phoneEscalation: context?.phoneEscalation === true,
      category,
      activeAgents: category === 'complete' ? getActiveAgentCount(sessionId) : 0,
    });
    if (!decision.send) return decision;
    void deliver({
      title: getSessionName(sessionId) ?? 'Glimmervoid',
      body: message || 'Session needs attention',
      tag: `glimmervoid-session-${sessionId}`,
      hash: sessionHash(sessionId),
    });
    return decision;
  };
}

export { createWebPushChannel };
