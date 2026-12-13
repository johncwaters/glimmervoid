import { z } from 'zod';
import { WebPushSubscription } from '../web-push.ts';
import { loose, nullableString, optionalError, requestId } from './control-fields.ts';

export const pushClientVariants = [
  loose('push-key', { requestId }),
  loose('push-subscribe', { subscription: WebPushSubscription, requestId }),
  loose('push-unsubscribe', { endpoint: z.string(), requestId }),
  loose('push-test', { endpoint: z.string(), requestId }),
] as const;

export const pushServerVariants = [
  loose('push-result', { requestId, ok: z.boolean(), error: optionalError, publicKey: nullableString.optional() }),
] as const;
