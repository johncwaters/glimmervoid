import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { clock } from '../../shared/clock.ts';
import type { DeliveryFailure } from '../../shared/contracts/index.ts';
import type { WebPushSubscription } from '../../shared/contracts/web-push.ts';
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
  isOutdated?: boolean;
}

interface WebPushOptions {
  storePath: string;
  isDeviceTrusted: (deviceId: string) => boolean;
  onFailureChanged?: () => void;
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

function createWebPush({ storePath, isDeviceTrusted, onFailureChanged = () => {}, warn = console.warn }: WebPushOptions) {
  const store = createWebPushStore(storePath, warn);
  const vapidAuthorization = createVapidAuthorizer(clock.nowMs);
  let lastFailure: (DeliveryFailure & { subscription: StoredPushSubscription }) | null = null;

  function forgetFailureWhere(isSettled: (failed: StoredPushSubscription) => boolean): void {
    if (!lastFailure || !isSettled(lastFailure.subscription)) return;
    lastFailure = null;
    onFailureChanged();
  }

  function noteOutcome(subscription: StoredPushSubscription, { ok, error, isOutdated }: PushSendResult): void {
    if (ok) {
      forgetFailureWhere((failed) => recipientIdOf(failed) === recipientIdOf(subscription));
      return;
    }
    if (isOutdated) return;
    lastFailure = { subscription, message: error ?? 'The send failed.', failedAt: clock.nowMs() };
    onFailureChanged();
  }

  function isStored({ id }: StoredPushSubscription): boolean {
    return store.subscriptions().some((stored) => stored.id === id);
  }

  function isTrusted({ deviceId }: StoredPushSubscription): boolean {
    return deviceId === null || isDeviceTrusted(deviceId);
  }

  function subscriptionsOf(recipientId: string): StoredPushSubscription[] {
    return store.subscriptions().filter((stored) => recipientIdOf(stored) === recipientId);
  }

  async function sendTo(subscription: StoredPushSubscription | undefined, notice: WebPushNotice): Promise<PushSendResult> {
    if (!subscription) return { ok: false, error: 'This device is not subscribed.', isFinal: true };
    if (!isTrusted(subscription)) return { ok: false, error: 'This device is not paired.', isFinal: true };
    return postNotice(subscription, notice);
  }

  async function postNotice(subscription: StoredPushSubscription, notice: WebPushNotice): Promise<PushSendResult> {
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
      warn(`[web-push] ${pushService} answered ${statusCode}`);
      const wasRemovedMeanwhile = !isStored(subscription);
      if (GONE_STATUS_CODES.has(statusCode)) {
        store.remove(subscription.id);
        return { ok: false, error: `${pushService} says the device is no longer subscribed. Turn push notifications on again on that device.`, isFinal: true, isOutdated: wasRemovedMeanwhile || subscriptionsOf(recipientIdOf(subscription)).length > 0 };
      }
      return { ok: false, error: `${pushService} answered ${statusCode}`, isFinal: isFinalHttpRefusal(statusCode), isOutdated: wasRemovedMeanwhile };
    } catch (error) {
      warn(`[web-push] ${pushService} did not take the push: ${errorMessage(error)}`);
      return { ok: false, error: errorMessage(error), isFinal: !hasEncrypted, isOutdated: !isStored(subscription) };
    }
  }

  async function sendToRecipient(recipientId: string, notice: WebPushNotice): Promise<PushSendResult> {
    const subscriptions = subscriptionsOf(recipientId);
    const results = await Promise.all(subscriptions.map((subscription) => sendTo(subscription, notice)));
    const outcome = results.find(({ ok }) => ok) ?? results.find(({ isFinal }) => !isFinal) ?? results[0];
    const [subscription] = subscriptions;
    if (!outcome || !subscription) return sendTo(undefined, notice);
    noteOutcome(subscription, outcome);
    return outcome;
  }

  async function sendTest(endpoint: string): Promise<PushSendResult> {
    const subscription = store.subscriptions().find((stored) => stored.endpoint === endpoint);
    const outcome = await sendTo(subscription, TEST_NOTICE);
    if (subscription && isTrusted(subscription)) noteOutcome(subscription, outcome);
    return outcome;
  }

  return {
    publicKey: () => vapidPublicKeyOf(store.vapidKey()),
    subscribe(subscription: WebPushSubscription, deviceId: string | null): void {
      const isAlreadySubscribed = store.subscriptions().some((stored) => stored.endpoint === subscription.endpoint);
      store.subscribe(subscription, deviceId);
      if (!isAlreadySubscribed) forgetFailureWhere((failed) => deviceId !== null && failed.deviceId === deviceId);
    },
    unsubscribe(endpoint: string): void {
      store.unsubscribe(endpoint);
      forgetFailureWhere((failed) => failed.endpoint === endpoint);
    },
    sendTest,
    reachableRecipientIds: () => [...new Set(store.subscriptions().filter(isTrusted).map(recipientIdOf))],
    isPhone: (recipientId: string) => subscriptionsOf(recipientId).some(({ isPhone }) => isPhone === true),
    send: sendToRecipient,
    lastFailure(): DeliveryFailure | null {
      if (!lastFailure || !isTrusted(lastFailure.subscription)) return null;
      return { message: lastFailure.message, failedAt: lastFailure.failedAt };
    },
  };
}

type WebPush = ReturnType<typeof createWebPush>;

export { createWebPush };
export type { WebPush };
