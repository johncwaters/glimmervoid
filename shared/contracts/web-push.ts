import { z } from 'zod';

const MAX_ENDPOINT_CHARS = 2048;
const MAX_ORIGIN_CHARS = 512;
const P256_POINT_CHARS = 87;
const AUTH_SECRET_CHARS = 22;

export const WebPushSubscription = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(MAX_ENDPOINT_CHARS),
  p256dh: z.base64url().length(P256_POINT_CHARS),
  auth: z.base64url().length(AUTH_SECRET_CHARS),
  origin: z.url({ protocol: /^https?$/ }).max(MAX_ORIGIN_CHARS),
});
export type WebPushSubscription = z.infer<typeof WebPushSubscription>;

export const WebPushStoreFile = z.object({
  version: z.literal(1),
  vapidKey: z.object({ kty: z.literal('EC'), crv: z.literal('P-256'), x: z.string(), y: z.string(), d: z.string() }),
  subscriptions: z.array(WebPushSubscription.extend({ id: z.string(), deviceId: z.string().nullable(), endpoint: z.url() })),
});
export type WebPushStoreFile = z.infer<typeof WebPushStoreFile>;

export const QueuedWebPush = z.object({
  subscriptionId: z.string(),
  notice: z.object({ title: z.string(), body: z.string(), tag: z.string(), hash: z.string() }),
});
export type WebPushNotice = z.infer<typeof QueuedWebPush>['notice'];
