import http from 'node:http';
import https from 'node:https';
import { z } from 'zod';

interface TelegramBody {
  chat_id: string;
  text: string;
}

type TelegramTransport = (url: string, body: TelegramBody, options?: TelegramSendBounds) => Promise<unknown>;

interface TelegramSendBounds {
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10000;

interface SendTelegramOptions {
  botToken: string;
  chatId: string;

  text: string;

  tag?: string;

  transport?: TelegramTransport | null;

  timeoutMs?: number;

  apiBaseUrl?: string;
}

interface SendTelegramResult {
  ok: boolean;
  error: string | null;
  isUnanswered?: boolean;
  statusCode?: number;
  retryAfterMs?: number;
}

const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';
const OUTER_TIMEOUT_GRACE_MS = 1000;

function unansweredError(timeoutMs: number): Error & { isUnanswered: true } {
  return Object.assign(new Error(noAnswerText(timeoutMs)), { isUnanswered: true as const });
}

function isUnansweredError(error: unknown): boolean {
  return error instanceof Error && 'isUnanswered' in error && error.isUnanswered === true;
}

function telegramRefusal(statusCode: number, responseText: string): Error & { statusCode: number; retryAfterMs?: number } {
  const { description, retryAfterSeconds } = telegramRefusalDetails(responseText);
  const refusal = new Error(description ? `Telegram answered ${statusCode}: ${description}` : `Telegram answered ${statusCode}`);
  return Object.assign(refusal, { statusCode, retryAfterMs: retryAfterSeconds === undefined ? undefined : retryAfterSeconds * 1000 });
}

const RefusalBody = z.object({
  description: z.string().optional().catch(undefined),
  parameters: z.object({ retry_after: z.number().positive().optional() }).optional().catch(undefined),
});

function telegramRefusalDetails(responseText: string): { description: string; retryAfterSeconds?: number } {
  try {
    const { description = '', parameters } = RefusalBody.parse(JSON.parse(responseText));
    return { description: description.slice(0, 200), retryAfterSeconds: parameters?.retry_after };
  } catch {
    return { description: '' };
  }
}

function noAnswerText(timeoutMs: number): string {
  const waited = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`;
  return `Telegram did not answer within ${waited}`;
}

function defaultTransport(url: string, bodyObject: TelegramBody, options?: TelegramSendBounds): Promise<void> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObject);
    const requestModule = url.startsWith('http:') ? http : https;
    const req = requestModule.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        const responseChunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => { responseChunks.push(chunk); });
        res.on('end', () => {
          const statusCode = res.statusCode ?? 0;
          if (statusCode >= 200 && statusCode < 300) {
            resolve();
            return;
          }
          reject(telegramRefusal(statusCode, Buffer.concat(responseChunks).toString('utf8')));
        });
      },
    );
    let hasWrittenWholeRequest = false;
    req.on('finish', () => { hasWrittenWholeRequest = true; });
    req.on('error', reject);
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (timeoutMs > 0) {
      const answerTimer = setTimeout(() => {
        req.destroy(hasWrittenWholeRequest ? unansweredError(timeoutMs) : new Error(noAnswerText(timeoutMs)));
      }, timeoutMs);
      req.on('close', () => { clearTimeout(answerTimer); });
    }
    req.write(body);
    req.end();
  });
}

async function withinTimeout<T>(work: Promise<T>, timeoutMs: number, statedTimeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  void work.catch(() => {});
  let expiryTimer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_resolve, rejectOnExpiry) => {
    expiryTimer = setTimeout(() => rejectOnExpiry(new Error(noAnswerText(statedTimeoutMs))), timeoutMs);
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    if (expiryTimer) clearTimeout(expiryTimer);
  }
}

async function sendTelegramMessage({
  botToken, chatId, text, tag = 'telegram', transport, timeoutMs = DEFAULT_TIMEOUT_MS, apiBaseUrl = TELEGRAM_API_BASE_URL,
}: SendTelegramOptions): Promise<SendTelegramResult> {
  const send = transport || defaultTransport;
  const url = `${apiBaseUrl}/bot${botToken}/sendMessage`;
  const outerTimeoutMs = timeoutMs > 0 ? timeoutMs + OUTER_TIMEOUT_GRACE_MS : timeoutMs;

  try {
    await withinTimeout(send(url, { chat_id: chatId, text }, { timeoutMs }), outerTimeoutMs, timeoutMs);
    return { ok: true, error: null };
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : String(err);
    console.warn(`[${tag}] ${message}`);
    const { statusCode, retryAfterMs } = (err ?? {}) as Partial<ReturnType<typeof telegramRefusal>>;
    return { ok: false, error: message, isUnanswered: isUnansweredError(err), statusCode, retryAfterMs };
  }
}

export { sendTelegramMessage };
export type { SendTelegramResult };
