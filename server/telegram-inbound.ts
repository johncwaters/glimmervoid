import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseInboundUpdate, routeInbound } from './core/telegram-inbound-core.ts';
import type { InboundRoute } from './core/telegram-inbound-core.ts';
import { outcomeTextOf } from './core/session-reply-core.ts';
import { replyToSession } from './session-reply.ts';
import type { LinkedSessions } from './machines/linked-sessions.ts';
import { errorMessage } from '../shared/text.ts';
import type { Session } from '../session/sessions.ts';

const LONG_POLL_SECONDS = 25;
const REQUEST_TIMEOUT_MS = (LONG_POLL_SECONDS + 10) * 1000;
const ERROR_BACKOFF_MS = 10_000;
const LASTING_REFUSAL_STATUS_CODES = new Set([401, 404, 409]);

class TelegramPollRefusal extends Error {
  readonly statusCode: number;

  constructor(statusCode: number) {
    super(statusCode === 409 ? 'Telegram refused getUpdates with 409: another process polls this bot or a webhook is set, so Telegram replies are off' : `Telegram refused getUpdates with ${statusCode}, so Telegram replies are off until the bot token changes`);
    this.statusCode = statusCode;
  }
}

const NO_LINKED_SESSIONS: LinkedSessions = {
  list: () => [],
  awayMachineNames: () => [],
  heldAskIdOf: () => null,
  reply: () => Promise.reject(new Error('no machine is linked')),
};

interface TelegramInboundConfig {
  botToken: string;
  chatId: string;
  isAcceptingReplies: boolean;
}

type FetchUpdates = (botToken: string, query: { offset: number; timeoutSeconds: number }, abandoned: AbortSignal) => Promise<unknown[]>;

interface TelegramInboundDeps {
  readConfig: () => TelegramInboundConfig;
  liveSessions: () => Iterable<Session>;
  linkedSessions?: LinkedSessions;
  replyInChat: (text: string) => unknown;
  onLastingRefusal: (message: string) => void;
  logger: Pick<Console, 'warn'>;
  fetchUpdates?: FetchUpdates;
}

function updatesOf(responseText: string): unknown[] {
  const parsed: unknown = JSON.parse(responseText);
  if (typeof parsed !== 'object' || parsed === null || !('ok' in parsed) || parsed.ok !== true || !('result' in parsed) || !Array.isArray(parsed.result)) {
    throw new Error('Telegram getUpdates answered without a result list');
  }
  return parsed.result;
}

function fetchTelegramUpdates(botToken: string, { offset, timeoutSeconds }: { offset: number; timeoutSeconds: number }, abandoned: AbortSignal): Promise<unknown[]> {
  const url = `https://api.telegram.org/bot${botToken}/getUpdates?offset=${offset}&timeout=${timeoutSeconds}&allowed_updates=${encodeURIComponent('["message"]')}`;
  return new Promise((resolve, reject) => {
    const request = https.get(url, { signal: abandoned }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      response.on('end', () => {
        const statusCode = response.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          reject(new TelegramPollRefusal(statusCode));
          return;
        }
        try {
          resolve(updatesOf(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.setTimeout(REQUEST_TIMEOUT_MS, () => { request.destroy(new Error('Telegram getUpdates timed out')); });
  });
}

function createTelegramInbound({ readConfig, liveSessions, linkedSessions = NO_LINKED_SESSIONS, replyInChat, onLastingRefusal, logger, fetchUpdates = fetchTelegramUpdates }: TelegramInboundDeps) {
  const stopping = new AbortController();
  let nextOffset: number | null = null;
  let pollingToken = '';
  let refusedToken: string | null = null;
  let wakeIdleLoop: (() => void) | null = null;
  stopping.signal.addEventListener('abort', () => noteConfigChanged(), { once: true });

  function noteConfigChanged(): void {
    const wake = wakeIdleLoop;
    wakeIdleLoop = null;
    wake?.();
  }

  function untilConfigChanges(): Promise<void> {
    return new Promise((resolve) => { wakeIdleLoop = resolve; });
  }

  function pause(delayMs: number): Promise<void> {
    return sleep(delayMs, undefined, { signal: stopping.signal, ref: false }).catch(() => {});
  }

  function act(route: InboundRoute): void {
    if (route.kind === 'reply') {
      replyInChat(route.text);
      return;
    }
    const session = [...liveSessions()].find((candidate) => candidate.id === route.session.id);
    if (session !== undefined) {
      replyInChat(outcomeTextOf(session, replyToSession(session, route.reply)));
      return;
    }
    linkedSessions.reply(route.session, route.reply)
      .then(replyInChat)
      .catch((error: unknown) => logger.warn(`[telegram-inbound] a reply for a linked machine failed: ${errorMessage(error)}`));
  }

  function handle(updates: readonly unknown[], chatId: string): void {
    for (const update of updates) {
      const parsed = parseInboundUpdate(update, chatId);
      if (parsed === null) continue;
      nextOffset = Math.max(nextOffset ?? 0, parsed.updateId + 1);
      if (parsed.message === null) continue;
      act(routeInbound(parsed.message, [...liveSessions(), ...linkedSessions.list()], linkedSessions.awayMachineNames()));
    }
  }

  async function skipBacklog(botToken: string): Promise<void> {
    const backlog = await fetchUpdates(botToken, { offset: -1, timeoutSeconds: 0 }, stopping.signal);
    const lastUpdateIds = backlog.flatMap((update) => parseInboundUpdate(update, '')?.updateId ?? []);
    nextOffset = lastUpdateIds.length > 0 ? Math.max(...lastUpdateIds) + 1 : 0;
  }

  async function pollOnce(): Promise<void> {
    const { botToken, chatId, isAcceptingReplies } = readConfig();
    if (botToken !== refusedToken) refusedToken = null;
    if (!isAcceptingReplies || botToken.length === 0 || chatId.length === 0 || botToken === refusedToken) {
      nextOffset = null;
      await untilConfigChanges();
      return;
    }
    if (botToken !== pollingToken) {
      pollingToken = botToken;
      nextOffset = null;
    }
    if (nextOffset === null) {
      await skipBacklog(botToken);
      return;
    }
    const updates = await fetchUpdates(botToken, { offset: nextOffset, timeoutSeconds: LONG_POLL_SECONDS }, stopping.signal);
    if (stopping.signal.aborted) return;
    const current = readConfig();
    if (!current.isAcceptingReplies || current.botToken !== botToken) return;
    handle(updates, current.chatId);
  }

  async function run(): Promise<void> {
    while (!stopping.signal.aborted) {
      try {
        await pollOnce();
      } catch (error) {
        if (stopping.signal.aborted) return;
        logger.warn(`[telegram-inbound] ${errorMessage(error)}`);
        if (error instanceof TelegramPollRefusal && LASTING_REFUSAL_STATUS_CODES.has(error.statusCode)) {
          refusedToken = pollingToken;
          onLastingRefusal(error.message);
          continue;
        }
        await pause(ERROR_BACKOFF_MS);
      }
    }
  }

  return {
    start: () => { void run(); },
    stop: () => { stopping.abort(); },
    noteConfigChanged,
  };
}

export { createTelegramInbound };
