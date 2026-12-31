import type { IncomingMessage } from 'node:http';
import type { Request, Response } from 'express';
import type { z } from 'zod';

import { LINKED_HOME_HEADER, LinkedHomeId } from '../../shared/contracts/machines.ts';
import type { LinkedHomeKind } from '../../shared/contracts/spawned-children.ts';
import { parseJsonBody, readCappedBody } from '../http-body.ts';

const HOME_REQUEST_CAP_BYTES = 256 * 1024;

interface LinkedHome {
  homeId: string;
  deviceId: string;
  linkKind?: LinkedHomeKind;
  homeOrigin?: string;
}

interface LinkedHomeCheck {
  isRemoteRequest: (request: IncomingMessage) => boolean;
  deviceIdOf: (request: IncomingMessage) => string | null;
}

interface HomeReply {
  status: number;
  body: object;
}

type AnswerHome = <Body>(request: Request, response: Response, schema: z.ZodType<Body>, act: (home: LinkedHome, body: Body) => Promise<HomeReply> | HomeReply) => Promise<void>;

const NOT_UNDERSTOOD: HomeReply = { status: 400, body: { ok: false, error: 'did not understand the request. Update Glimmervoid on both machines.' } };
const NOT_A_LINKED_HOME: HomeReply = { status: 404, body: { ok: false, error: 'answered on the remote listener only, to a linked Glimmervoid' } };

function linkKindOf(home: LinkedHome): LinkedHomeKind {
  return home.linkKind ?? 'inbound';
}

function linkedHomeOf(request: IncomingMessage, deviceId: string | null): LinkedHome | null {
  const homeId = LinkedHomeId.safeParse(request.headers[LINKED_HOME_HEADER]);
  return deviceId === null || !homeId.success ? null : { homeId: homeId.data, deviceId, linkKind: 'inbound' };
}

function isSameHome(first: LinkedHome, second: LinkedHome): boolean {
  if (linkKindOf(first) !== linkKindOf(second)) return false;
  return first.homeId === second.homeId || first.deviceId === second.deviceId;
}

function createAnswerHome({ isRemoteRequest, deviceIdOf }: LinkedHomeCheck): AnswerHome {
  return async (request, response, schema, act) => {
    const home = linkedHomeOf(request, deviceIdOf(request));
    if (!isRemoteRequest(request) || home === null) {
      request.resume();
      response.status(NOT_A_LINKED_HOME.status).json(NOT_A_LINKED_HOME.body);
      return;
    }
    const bodyText = await readCappedBody(request, HOME_REQUEST_CAP_BYTES, () => { response.status(413).json({ ok: false, error: 'the request is too large' }); });
    if (bodyText === null) return;
    const parsed = schema.safeParse(parseJsonBody(bodyText));
    const reply = parsed.success ? await act(home, parsed.data) : NOT_UNDERSTOOD;
    response.setHeader('Cache-Control', 'no-store');
    response.status(reply.status).json(reply.body);
  };
}

export { createAnswerHome, isSameHome, linkedHomeOf, linkKindOf, NOT_A_LINKED_HOME, NOT_UNDERSTOOD };
export type { AnswerHome, LinkedHome, LinkedHomeCheck };
