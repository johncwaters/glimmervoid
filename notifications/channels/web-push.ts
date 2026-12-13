import type { WebPush } from '../../server/web-push/web-push.ts';
import type { OutcomeRecorder } from '../../shared/outcome-names.ts';
import { sessionHash } from '../../shared/session-link.ts';
import type { PhoneTarget } from '../phone-alerts.ts';

interface AlertedSession {
  name: string;
  projectName: string;
  agentLabel: string;
}

interface WebPushTargetDeps {
  webPush: Pick<WebPush, 'reachableRecipientIds' | 'isPhone' | 'send'>;
  getSession: (sessionId: string) => AlertedSession | undefined;
  recordOutcome: OutcomeRecorder;
}

function withAgentAsSubject(message: string, { name, agentLabel }: AlertedSession): string {
  const isAboutSession = message.startsWith(`${name} `) || message.startsWith(`${name}: `);
  return isAboutSession ? `${agentLabel}${message.slice(name.length)}` : message;
}

function noticeTextOf(message: string, session: AlertedSession | undefined): { title: string; body: string } {
  if (!session) return { title: 'Glimmervoid', body: message };
  const { name, projectName } = session;
  return { title: name === projectName ? name : `${name} (${projectName})`, body: `Glimmervoid: ${withAgentAsSubject(message, session)}` };
}

function createWebPushTargets({ webPush, getSession, recordOutcome }: WebPushTargetDeps): () => PhoneTarget[] {
  return () => webPush.reachableRecipientIds().map((recipientId) => ({
    id: `push:${recipientId}`,
    role: webPush.isPhone(recipientId) ? 'phone-push' : undefined,
    rateLimitKey: recipientId,
    groupWindowMs: 0,
    nextBatchOf: (alerts) => alerts.slice(0, 1),
    async send([alert]) {
      if (!alert) return { kind: 'delivered' };
      const { ok, isFinal } = await webPush.send(recipientId, {
        ...noticeTextOf(alert.message, getSession(alert.sessionId)),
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
