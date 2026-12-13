import https from 'node:https';
import { SLACK_WEBHOOK_URL_PREFIX } from '../shared/contracts/browser-config.ts';
import { errorMessage } from '../shared/text.ts';
import { isFinalHttpRefusal } from './core/http-refusal-core.ts';

const SLACK_TIMEOUT_MS = 10_000;

interface SendSlackOptions {
  webhookUrl: string;
  text: string;
}

function slackEscaped(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function postWebhook(webhookUrl: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ text: slackEscaped(text) });
    const request = https.request(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    }, (response) => {
      response.resume();
      const statusCode = response.statusCode ?? 0;
      if (statusCode >= 200 && statusCode < 300) {
        resolve();
        return;
      }
      reject(Object.assign(new Error(`Slack answered ${statusCode}`), { statusCode }));
    });
    request.on('error', reject);
    request.write(body);
    request.end();
  });
}

async function sendSlackMessage({ webhookUrl, text }: SendSlackOptions): Promise<{ ok: boolean; error: string | null; isFinal?: boolean }> {
  if (!webhookUrl.startsWith(SLACK_WEBHOOK_URL_PREFIX)) return { ok: false, error: `the webhook URL must start with ${SLACK_WEBHOOK_URL_PREFIX}`, isFinal: true };
  try {
    await postWebhook(webhookUrl, text);
    return { ok: true, error: null };
  } catch (error) {
    console.warn(`[channel:slack] ${errorMessage(error)}`);
    const { statusCode = 0 } = (error ?? {}) as { statusCode?: number };
    return { ok: false, error: errorMessage(error), isFinal: isFinalHttpRefusal(statusCode) };
  }
}

export { sendSlackMessage };
