import type { ClientMessageOf } from '../../../shared/contracts/index.ts';
import { errorMessage } from '../../../shared/text.ts';
import type { ControlSocket } from '../../backend/backend-websockets.ts';
import type { ControlHandlerDeps } from '../../control-handlers.ts';
import type { WebPush } from '../../web-push/web-push.ts';
import type { ControlContext } from '../control-context.ts';
import { replyTo } from '../control-context.ts';
import type { ControlHandlerGroup, ControlHandlerTable, InvalidReplyTable } from '../core/control-dispatch-core.ts';

type PushRequest = ClientMessageOf<'push-key' | 'push-subscribe' | 'push-unsubscribe' | 'push-test'>;
type PushAnswer = { ok: boolean; error: string | null; publicKey?: string };

const PUSH_OFF: PushAnswer = { ok: false, error: 'Push notifications are not running on this server.' };

function invalidPushReply(_msg: unknown, requestId: string | null, message: string) {
  return { type: 'push-result', requestId, ok: false, error: message };
}

function createPushHandlers(_context: ControlContext, { webPush = null, phoneAlerts = null }: ControlHandlerDeps): ControlHandlerGroup {
  async function answer(msg: PushRequest, ws: ControlSocket, act: (push: WebPush) => PushAnswer | Promise<PushAnswer>): Promise<void> {
    try {
      const { ok, error, publicKey } = webPush ? await act(webPush) : PUSH_OFF;
      replyTo(ws, msg, 'push-result', { ok, error, publicKey });
    } catch (error) {
      replyTo(ws, msg, 'push-result', { ok: false, error: errorMessage(error) });
    }
  }

  const handlers = {
    'push-key': (msg, ws) => answer(msg, ws, (push) => ({ ok: true, error: null, publicKey: push.publicKey() })),
    'push-subscribe': (msg, ws) => answer(msg, ws, (push) => {
      push.subscribe(msg.subscription, ws.glimmervoidDeviceId ?? null);
      phoneAlerts?.retryRefused();
      return { ok: true, error: null };
    }),
    'push-unsubscribe': (msg, ws) => answer(msg, ws, (push) => {
      push.unsubscribe(msg.endpoint);
      return { ok: true, error: null };
    }),
    'push-test': (msg, ws) => answer(msg, ws, (push) => push.sendTest(msg.endpoint)),
  } satisfies ControlHandlerTable;

  const invalidReplies = {
    'push-key': invalidPushReply,
    'push-subscribe': invalidPushReply,
    'push-unsubscribe': invalidPushReply,
    'push-test': invalidPushReply,
  } satisfies InvalidReplyTable;

  return { handlers, invalidReplies };
}

export { createPushHandlers };
