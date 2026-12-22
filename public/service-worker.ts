import type { OfflinePageKind } from './offline-page-kind-core.ts';

type ExtendableEventLike = Event & { waitUntil(pending: Promise<unknown>): void };
type FetchEventLike = Event & { request: Request; respondWith(response: Promise<Response>): void };
type PushEventLike = ExtendableEventLike & { data: { text(): string } | null };
type NotificationClickEventLike = ExtendableEventLike & { notification: Notification };
type WindowClientLike = { frameType: string; focus(): Promise<unknown>; navigate(url: string): Promise<unknown> };
type ServiceWorkerScopeLike = {
  skipWaiting(): Promise<void>;
  registration: { showNotification(title: string, options: NotificationOptions & { renotify: boolean }): Promise<void> };
  clients: { claim(): Promise<void>; matchAll(options: { type: 'window' }): Promise<WindowClientLike[]>; openWindow(url: string): Promise<unknown> };
};
type PushNotice = { title: string; body: string; navigate: string; tag: string };

const SERVER_PROBE_PATH = '/manifest.webmanifest';
const SERVER_PROBE_INTERVAL_MS = 2000;
const NOTIFICATION_ICON_PATH = '/app-icons/icon-192.png';
const START_LINK = 'glimmervoid://start';

const TAILSCALE_APP_LINK = 'intent://navigate#Intent;scheme=tailscale;package=com.tailscale.ipn;end';

const OFFLINE_PAGE_STYLE = `
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f0d15; color: #b0aabf; font-family: 'CommitMono', 'Cascadia Code', 'Fira Code', 'Consolas', 'Menlo', monospace; }
  main { max-width: 22rem; padding: 0 16px; text-align: center; }
  h1 { font-size: 16px; line-height: 1.3; font-weight: 700; margin: 0 0 8px; color: #efedf6; }
  p { font-size: 14px; line-height: 1.5; margin: 0 0 24px; text-wrap: balance; }
  .action { display: inline-block; padding: 12px 16px; border: 1px solid #b688fe; border-radius: 4px; color: #b688fe; font-size: 16px; line-height: 1.3; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; text-decoration: none; }
  .action:focus-visible { outline: 2px solid #b688fe; outline-offset: 2px; }
  .action[hidden] { display: none; }
`;

const RELOAD_WHEN_SERVER_ANSWERS_SCRIPT = `
  setInterval(() => {
    fetch('${SERVER_PROBE_PATH}', { cache: 'no-store' }).then((response) => { if (response.ok) location.reload(); }, () => {});
  }, ${SERVER_PROBE_INTERVAL_MS});
`;

const LOCAL_PAGE_BODY = `
  <h1>Glimmervoid is not running</h1>
  <p id="status" role="status">Start it, and the dashboard opens when it is ready.</p>
  <a class="action" id="start" href="${START_LINK}">Start Glimmervoid</a>
`;

const LOCAL_PAGE_SCRIPT = `
  document.getElementById('start').addEventListener('click', () => {
    document.getElementById('status').textContent = 'Starting. The dashboard opens when it is ready.';
  });
`;

const TAILNET_PAGE_BODY = `
  <h1>Can't reach Glimmervoid</h1>
  <p>Turn on Tailscale. The dashboard opens when it connects.</p>
  <a class="action" id="open-tailscale" href="${TAILSCALE_APP_LINK}" hidden>Open Tailscale</a>
`;

const SHOW_TAILSCALE_LINK_ON_ANDROID_SCRIPT = `
  if (/Android/.test(navigator.userAgent)) document.getElementById('open-tailscale').hidden = false;
`;

const REMOTE_PAGE_BODY = `
  <h1>Can't reach Glimmervoid</h1>
  <p>Check your connection. The dashboard opens when it is back.</p>
`;

function offlinePageContent(kind: OfflinePageKind): { body: string; script: string } {
  switch (kind) {
    case 'local':
      return { body: LOCAL_PAGE_BODY, script: LOCAL_PAGE_SCRIPT };
    case 'tailnet':
      return { body: TAILNET_PAGE_BODY, script: SHOW_TAILSCALE_LINK_ON_ANDROID_SCRIPT };
    case 'remote':
      return { body: REMOTE_PAGE_BODY, script: '' };
  }
}

function offlinePageHtml(kind: OfflinePageKind): string {
  const { body, script } = offlinePageContent(kind);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Glimmervoid</title>
<style>${OFFLINE_PAGE_STYLE}</style>
</head>
<body>
<main>${body}</main>
<script>${script}${RELOAD_WHEN_SERVER_ANSWERS_SCRIPT}</script>
</body>
</html>
`;
}

function parseOfflinePageKind(value: string | null): OfflinePageKind {
  if (value === 'tailnet' || value === 'remote') return value;
  return 'local';
}

const offlinePageKindForThisHost = parseOfflinePageKind(new URL(self.location.href).searchParams.get('page'));

function isExtendableEvent(event: Event): event is ExtendableEventLike {
  return 'waitUntil' in event;
}

function isFetchEvent(event: Event): event is FetchEventLike {
  return 'request' in event && 'respondWith' in event;
}

function isServiceWorkerScope(scope: object): scope is ServiceWorkerScopeLike {
  return 'skipWaiting' in scope && 'clients' in scope;
}

function isPushEvent(event: Event): event is PushEventLike {
  return isExtendableEvent(event) && 'data' in event;
}

function isNotificationClickEvent(event: Event): event is NotificationClickEventLike {
  return isExtendableEvent(event) && 'notification' in event;
}

function pushNoticeOf(payloadText: string): PushNotice {
  const fallback = { title: 'Glimmervoid', body: 'A session needs you.', navigate: '/', tag: 'glimmervoid' };
  try {
    const payload: { notification?: Partial<PushNotice> } = JSON.parse(payloadText);
    return { ...fallback, ...payload.notification };
  } catch {
    return fallback;
  }
}

async function openLink(scope: ServiceWorkerScopeLike, link: string): Promise<void> {
  const openPages = await scope.clients.matchAll({ type: 'window' });
  const dashboard = openPages.find((page) => page.frameType === 'top-level');
  if (!dashboard) {
    await scope.clients.openWindow(link);
    return;
  }
  await dashboard.focus();
  await dashboard.navigate(link);
}

function offlinePageResponse(): Response {
  return new Response(offlinePageHtml(offlinePageKindForThisHost), { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function navigateOrOfflinePage(request: Request): Promise<Response> {
  return fetch(request).catch(() => offlinePageResponse());
}

const workerScope: object = self;

self.addEventListener('install', (event) => {
  if (!isExtendableEvent(event) || !isServiceWorkerScope(workerScope)) return;
  event.waitUntil(workerScope.skipWaiting());
});

self.addEventListener('activate', (event) => {
  if (!isExtendableEvent(event) || !isServiceWorkerScope(workerScope)) return;
  event.waitUntil(workerScope.clients.claim());
});

self.addEventListener('fetch', (event) => {
  if (!isFetchEvent(event) || event.request.mode !== 'navigate') return;
  event.respondWith(navigateOrOfflinePage(event.request));
});

self.addEventListener('push', (event) => {
  if (!isPushEvent(event) || !isServiceWorkerScope(workerScope)) return;
  const { title, body, navigate, tag } = pushNoticeOf(event.data?.text() ?? '');
  event.waitUntil(workerScope.registration.showNotification(title, { body, tag, renotify: true, icon: NOTIFICATION_ICON_PATH, data: navigate }));
});

self.addEventListener('pushsubscriptionchange', (event) => {
  if (!isExtendableEvent(event) || !isServiceWorkerScope(workerScope)) return;
  event.waitUntil(workerScope.registration.showNotification('Push notifications need a refresh', { body: 'The browser ended the old subscription. Open Glimmervoid on this device to keep getting them.', tag: 'glimmervoid-push-refresh', renotify: true, icon: NOTIFICATION_ICON_PATH, data: '/' }));
});

self.addEventListener('notificationclick', (event) => {
  if (!isNotificationClickEvent(event) || !isServiceWorkerScope(workerScope)) return;
  event.notification.close();
  const link: unknown = event.notification.data;
  event.waitUntil(openLink(workerScope, typeof link === 'string' ? link : '/'));
});
