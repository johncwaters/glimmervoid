import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { clock } from '../../shared/clock.ts';
import { cutToLength } from '../../shared/display-text.ts';
import { errorMessage } from '../../shared/text.ts';
import { isFinalHttpRefusal } from '../core/http-refusal-core.ts';
import { createVapidAuthorizer, encryptPushPayload, vapidPublicKeyOf } from './web-push-encryption.ts';
import { createWebPushStore } from './web-push-store.ts';
import type { StoredPushSubscription } from './web-push-store.ts';

const DECLARATIVE_PUSH_VERSION = 8030;
const PUSH_LIFETIME_SECONDS = 24 * 60 * 60;
const PUSH_TIMEOUT_MS = 10_000;
const MAX_TITLE_CHARS = 100;
const MAX_BODY_CHARS = 300;
const MAX_TOPIC_CHARS = 32;
const GONE_STATUS_CODES = new Set([404, 410]);
const TEST_NOTICE: WebPushNotice = { title: 'Glimmervoid', body: 'Test notification. Sessions that need you reach this device.', tag: 'glimmervoid-test', hash: '' };

interface WebPushNotice {
  title: string;
  body: string;
  tag: string;
  hash: string;
}

interface PushSendResult {
  ok: boolean;
  error: string | null;
  isFinal?: boolean;
}

interface WebPushOptions {
  storePath: string;
  isDeviceTrusted: (deviceId: string) => boolean;
  warn?: (message: string) => void;
}

function topicOf(tag: string): string {
  return crypto.createHash('sha256').update(tag).digest('base64url').slice(0, MAX_TOPIC_CHARS);
}

function pushPayloadOf({ title, body, tag, hash }: WebPushNotice, origin: string): string {
  const navigate = new URL(`/${hash}`, origin).href;
  return JSON.stringify({ web_push: DECLARATIVE_PUSH_VERSION, notification: { title: cutToLength(title, MAX_TITLE_CHARS), body: cutToLength(body, MAX_BODY_CHARS), navigate, tag } });
}

function recipientIdOf({ deviceId, id }: StoredPushSubscription): string {
  return deviceId ?? id;
}

function postPush(endpoint: string, headers: Record<string, string | number>, body: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const requestModule = endpoint.startsWith('http:') ? http : https;
    const request = requestModule.request(endpoint, {
      method: 'POST',
      headers: { ...headers, 'Content-Length': body.length },
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
    request.end(body);
  });
}

function createWebPush({ storePath, isDeviceTrusted, warn = console.warn }: WebPushOptions) {
  const store = createWebPushStore(storePath, warn);
  const vapidAuthorization = createVapidAuthorizer(clock.nowMs);

  function isTrusted({ deviceId }: StoredPushSubscription): boolean {
    return deviceId === null || isDeviceTrusted(deviceId);
  }

  async function sendTo(subscription: StoredPushSubscription | undefined, notice: WebPushNotice): Promise<PushSendResult> {
    if (!subscription) return { ok: false, error: 'This device is not subscribed.', isFinal: true };
    if (!isTrusted(subscription)) return { ok: false, error: 'This device is not paired.', isFinal: true };
    const pushService = new URL(subscription.endpoint).host;
    let hasEncrypted = false;
    try {
      const body = encryptPushPayload({ plaintext: pushPayloadOf(notice, subscription.origin), p256dh: subscription.p256dh, auth: subscription.auth });
      hasEncrypted = true;
      const statusCode = await postPush(subscription.endpoint, {
        Authorization: vapidAuthorization(subscription.endpoint, store.vapidKey()),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: PUSH_LIFETIME_SECONDS,
        Topic: topicOf(notice.tag),
        Urgency: 'high',
      }, body);
      if (statusCode >= 200 && statusCode < 300) return { ok: true, error: null };
      if (GONE_STATUS_CODES.has(statusCode)) store.remove(subscription.id);
      warn(`[web-push] ${pushService} answered ${statusCode}`);
      return { ok: false, error: `${pushService} answered ${statusCode}`, isFinal: isFinalHttpRefusal(statusCode) };
    } catch (error) {
      warn(`[web-push] ${pushService} did not take the push: ${errorMessage(error)}`);
      return { ok: false, error: errorMessage(error), isFinal: !hasEncrypted };
    }
  }

  async function sendToRecipient(recipientId: string, notice: WebPushNotice): Promise<PushSendResult> {
    const subscriptions = store.subscriptions().filter((stored) => recipientIdOf(stored) === recipientId);
    const results = await Promise.all(subscriptions.map((subscription) => sendTo(subscription, notice)));
    return results.find(({ ok }) => ok) ?? results.find(({ isFinal }) => !isFinal) ?? results[0] ?? sendTo(undefined, notice);
  }

  return {
    publicKey: () => vapidPublicKeyOf(store.vapidKey()),
    subscribe: store.subscribe,
    unsubscribe: store.unsubscribe,
    sendTest: (endpoint: string) => sendTo(store.subscriptions().find((stored) => stored.endpoint === endpoint), TEST_NOTICE),
    reachableRecipientIds: () => [...new Set(store.subscriptions().filter(isTrusted).map(recipientIdOf))],
    send: sendToRecipient,
  };
}

type WebPush = ReturnType<typeof createWebPush>;

export { createWebPush };
export type { WebPush };
