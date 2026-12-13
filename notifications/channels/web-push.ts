import type { WebPush } from '../../server/web-push/web-push.ts';
import type { OutcomeRecorder } from '../../shared/outcome-names.ts';
import { sessionHash } from '../../shared/session-link.ts';
import type { PhoneTarget } from '../phone-alerts.ts';

interface WebPushTargetDeps {
  webPush: Pick<WebPush, 'reachableRecipientIds' | 'send'>;
  getSessionName: (sessionId: string) => string | undefined;
  recordOutcome: OutcomeRecorder;
}

function createWebPushTargets({ webPush, getSessionName, recordOutcome }: WebPushTargetDeps): () => PhoneTarget[] {
  return () => webPush.reachableRecipientIds().map((recipientId) => ({
    id: `push:${recipientId}`,
    rateLimitKey: recipientId,
    groupWindowMs: 0,
    nextBatchOf: (alerts) => alerts.slice(0, 1),
    async send([alert]) {
      if (!alert) return { kind: 'delivered' };
      const { ok, isFinal } = await webPush.send(recipientId, {
        title: getSessionName(alert.sessionId) ?? 'Glimmervoid',
        body: alert.message,
        tag: `glimmervoid-session-${alert.sessionId}`,
        hash: sessionHash(alert.sessionId),
      });
      recordOutcome(ok ? 'webPushDelivered' : 'webPushFailed');
      if (ok) return { kind: 'delivered' };
      return { kind: isFinal ? 'refused' : 'retry' };
    },
  }));
}

export { createWebPushTargets };
