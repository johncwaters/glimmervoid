import type { ServerMessage, ServerMessageOf } from '#shared/contracts/control-messages.ts';
import { describeFailure } from './client-error-core.ts';
import { sendControlRequest } from './control-ws.ts';
import { ensureNotificationPermission } from './notifications.ts';
import { serviceWorkerUrl } from './offline-page-kind-core.ts';
import { createSyncedSignal } from './ui/store-signal.ts';
import { getPushEndpoint, isPushEnabled, setPushEndpoint } from './ui-prefs.ts';

type PushState = { kind: 'off' | 'connecting' } | { kind: 'on'; endpoint: string } | { kind: 'failed'; reason: string };

const BLOCKED_TEXT = 'Blocked by the browser. Allow notifications for this site in its site settings, then turn this off and on.';
const NOT_ALLOWED_TEXT = 'This browser has not allowed notifications. Turn this off and on, then choose Allow.';

const PHONE_USER_AGENT = /iPhone|Android.*Mobile/;

export const pushState = createSyncedSignal<PushState>({ kind: 'off' });
let pendingChange: Promise<void> = Promise.resolve();
let notifyPushChoice = () => {};

function isPushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

export function canOfferPush(): boolean {
  if (!window.isSecureContext || isPushEnabled()) return false;
  if (isPushSupported()) return Notification.permission !== 'denied';
  return 'standalone' in navigator;
}

export function pushSupportHint(): string | null {
  if (!window.isSecureContext) return 'Push notifications need HTTPS, and this page is plain HTTP. Open the dashboard at its HTTPS address, or use Telegram.';
  if (isPushSupported()) return null;
  if ('standalone' in navigator) return 'On an iPhone or iPad, open the Share menu, choose Add to Home Screen, then open Glimmervoid from its new icon and turn this on there.';
  return 'This browser does not support push notifications.';
}

async function acceptedPushReply(request: Promise<ServerMessage>): Promise<ServerMessageOf<'push-result'>> {
  const reply = await request;
  if (reply.type !== 'push-result' || !reply.ok) throw new Error(reply.type === 'push-result' && reply.error ? reply.error : 'The server did not answer the push request.');
  return reply;
}

async function readyPushManager(): Promise<PushManager> {
  await navigator.serviceWorker.register(serviceWorkerUrl(location.hostname));
  const registration = await navigator.serviceWorker.ready;
  return registration.pushManager;
}

async function subscribeWithKey(pushManager: PushManager, applicationServerKey: string): Promise<PushSubscription> {
  const options = { userVisibleOnly: true, applicationServerKey };
  const existing = await pushManager.getSubscription();
  if (!existing) return pushManager.subscribe(options);
  return pushManager.subscribe(options).catch(async () => {
    await existing.unsubscribe();
    return pushManager.subscribe(options);
  });
}

async function retireEndpoint(endpoint: string | null): Promise<void> {
  if (endpoint === null) return;
  await acceptedPushReply(sendControlRequest('push-unsubscribe', { endpoint }));
}

async function connectPush(permission: NotificationPermission): Promise<PushState> {
  if (permission === 'denied') return { kind: 'failed', reason: BLOCKED_TEXT };
  if (permission !== 'granted') return { kind: 'failed', reason: NOT_ALLOWED_TEXT };
  const pushManager = await readyPushManager();
  const { publicKey } = await acceptedPushReply(sendControlRequest('push-key', {}));
  if (!publicKey) throw new Error('The server sent no push key.');
  const { endpoint, keys } = (await subscribeWithKey(pushManager, publicKey)).toJSON();
  if (!endpoint) throw new Error('The browser gave no push address.');
  await acceptedPushReply(sendControlRequest('push-subscribe', { subscription: { endpoint, p256dh: keys?.p256dh, auth: keys?.auth, origin: location.origin, isPhone: PHONE_USER_AGENT.test(navigator.userAgent) } }));
  const previousEndpoint = getPushEndpoint();
  if (previousEndpoint !== endpoint) await retireEndpoint(previousEndpoint);
  setPushEndpoint(endpoint);
  return { kind: 'on', endpoint };
}

async function disconnectPush(): Promise<PushState> {
  const pushManager = await readyPushManager();
  const subscription = await pushManager.getSubscription();
  const endpoint = subscription?.endpoint ?? getPushEndpoint();
  await subscription?.unsubscribe();
  await retireEndpoint(endpoint);
  setPushEndpoint(null);
  return { kind: 'off' };
}

function queuePushChange(change: () => Promise<PushState>, failureOf: (reason: string) => PushState): void {
  pendingChange = pendingChange.then(async () => {
    const next = await change().catch((error: unknown) => failureOf(describeFailure(error)));
    pushState.update(() => next);
  });
}

function queueConnect(permission: Promise<NotificationPermission>): void {
  if (pushState.peek().kind !== 'on') pushState.update(() => ({ kind: 'connecting' }));
  queuePushChange(async () => connectPush(await permission), (reason) => ({ kind: 'failed', reason: `Could not turn on push notifications: ${reason}` }));
}

export function onPushChoice(listener: () => void): void {
  notifyPushChoice = listener;
}

export function changePushEnabled(isEnabled: boolean): void {
  notifyPushChoice();
  if (pushSupportHint() !== null) return;
  if (isEnabled) {
    queueConnect(ensureNotificationPermission());
    return;
  }
  queuePushChange(disconnectPush, () => ({ kind: 'off' }));
}

export function syncPushSubscription(): void {
  if (!isPushEnabled() || pushSupportHint() !== null) return;
  queueConnect(Promise.resolve(Notification.permission));
}
