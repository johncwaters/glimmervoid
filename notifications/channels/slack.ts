import { sendSlackMessage } from '../../server/slack-transport.ts';
import type { PhoneTarget } from '../phone-alerts.ts';

function createSlackTargets(getWebhookUrl: () => string | undefined): () => PhoneTarget[] {
  return () => {
    const webhookUrl = getWebhookUrl();
    if (!webhookUrl?.trim()) return [];
    return [{
      id: 'slack',
      rateLimitKey: webhookUrl,
      groupWindowMs: 0,
      nextBatchOf: (alerts) => alerts.slice(0, 1),
      async send(alerts) {
        const { ok, isFinal } = await sendSlackMessage({ webhookUrl, text: alerts.map(({ message }) => message).join('\n') });
        if (ok) return { kind: 'delivered' };
        return { kind: isFinal ? 'refused' : 'retry' };
      },
    }];
  };
}

export { createSlackTargets };
