import { sessionTagFor, withoutSessionTags } from '../../server/core/telegram-inbound-core.ts';
import { telegramTestRefusal } from '../../server/core/telegram-delivery-core.ts';
import type { SendTelegramResult } from '../../server/telegram-transport.ts';
import type { PhoneAlert } from '../../shared/contracts/phone-alerts.ts';
import type { OutcomeRecorder } from '../../shared/outcome-names.ts';
import { cutToLength } from '../../shared/display-text.ts';
import type { PhoneSendOutcome, PhoneTarget } from '../phone-alerts.ts';

const GROUP_WINDOW_MS = 3000;
const MESSAGE_MAX_CHARS = 4096;
const MESSAGE_SEPARATOR = '\n';
const FINAL_REFUSAL_CODES: ReadonlySet<number | undefined> = new Set([400, 401, 403, 404]);

interface TelegramTargetDeps {
  getConfig: () => { botToken?: string; chatId?: string; acceptReplies?: boolean } | null | undefined;
  getHeldAskId: (sessionId: string) => string | null;
  send: (text: string) => Promise<SendTelegramResult>;
  recordOutcome: OutcomeRecorder;
}

function alertsFittingOneMessage(alerts: readonly PhoneAlert[]): readonly PhoneAlert[] {
  let messageLength = 0;
  const firstLeftOut = alerts.findIndex(({ message }, index) => {
    messageLength += message.length + (index === 0 ? 0 : MESSAGE_SEPARATOR.length);
    return index > 0 && messageLength > MESSAGE_MAX_CHARS;
  });
  return firstLeftOut === -1 ? alerts : alerts.slice(0, firstLeftOut);
}

function outcomeOf({ ok, isUnanswered, statusCode, retryAfterMs }: SendTelegramResult): PhoneSendOutcome {
  if (ok) return { kind: 'delivered' };
  if (isUnanswered) return { kind: 'delivered', isUnconfirmed: true };
  if (FINAL_REFUSAL_CODES.has(statusCode)) return { kind: 'refused' };
  return { kind: 'retry', retryAfterMs };
}

function createTelegramTargets({ getConfig, getHeldAskId, send, recordOutcome }: TelegramTargetDeps): () => PhoneTarget[] {
  const isTagged = () => getConfig()?.acceptReplies === true;

  function textOf(alerts: readonly PhoneAlert[]): string {
    const [firstAlert] = alerts;
    if (!firstAlert || !isTagged()) return cutToLength(alerts.map(({ message }) => message).join(MESSAGE_SEPARATOR), MESSAGE_MAX_CHARS);
    const tag = ` ${sessionTagFor(firstAlert.sessionId, getHeldAskId(firstAlert.sessionId))}`;
    return `${cutToLength(withoutSessionTags(firstAlert.message), MESSAGE_MAX_CHARS - tag.length)}${tag}`;
  }

  const targetFor = (botToken = '', chatId = ''): PhoneTarget => ({
    id: 'telegram',
    role: 'phone-push-fallback',
    rateLimitKey: `${botToken} ${chatId}`,
    groupWindowMs: GROUP_WINDOW_MS,
    nextBatchOf: (alerts) => (isTagged() ? alerts.slice(0, 1) : alertsFittingOneMessage(alerts)),
    async send(alerts) {
      const result = await send(textOf(alerts));
      recordOutcome(result.ok ? 'telegramDelivered' : 'telegramFailed');
      return outcomeOf(result);
    },
  });
  return () => {
    const { botToken, chatId } = getConfig() ?? {};
    return telegramTestRefusal({ botToken, chatId }) === null ? [targetFor(botToken, chatId)] : [];
  };
}

export { createTelegramTargets };
