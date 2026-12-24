import type { IncomingMessage } from 'node:http';
import type { Express, Request, Response } from 'express';
import type { z } from 'zod';

import { ChildVerbRequest, HOME_RUN_HEADER, HomeRunId, MACHINE_CHILDREN_ROUTE, MachineSpawnRequest, PlacedChildId } from '../../shared/contracts/machines.ts';
import type { ChildVerb, MachineChildReply } from '../../shared/contracts/machines.ts';
import type { ChildCaller, HomeChildren } from '../agent-api/home-children.ts';
import { parseJsonBody, readCappedBody } from '../http-body.ts';

const CHILD_REQUEST_CAP_BYTES = 256 * 1024;

interface ChildRoutesOptions {
  homeChildren: () => HomeChildren | null;
  isRemoteRequest: (request: IncomingMessage) => boolean;
  deviceIdOf: (request: IncomingMessage) => string | null;
}

interface ChildRouteReply {
  status: number;
  body: MachineChildReply;
}

const NOT_UNDERSTOOD: ChildRouteReply = { status: 400, body: { ok: false, error: 'did not understand the request. Update Glimmervoid on both machines.' } };

function mountChildRoutes(app: Express, { homeChildren, isRemoteRequest, deviceIdOf }: ChildRoutesOptions): void {
  function callerOf(request: Request): (ChildCaller & { children: HomeChildren }) | null {
    const children = homeChildren();
    const deviceId = deviceIdOf(request);
    const homeRunId = HomeRunId.safeParse(request.headers[HOME_RUN_HEADER]);
    if (!isRemoteRequest(request) || children === null || deviceId === null || !homeRunId.success) return null;
    return { children, deviceId, homeRunId: homeRunId.data };
  }

  async function answerWith<Body>(request: Request, response: Response, schema: z.ZodType<Body>, act: (caller: ChildCaller & { children: HomeChildren }, body: Body) => Promise<ChildRouteReply> | ChildRouteReply): Promise<void> {
    const caller = callerOf(request);
    if (caller === null) {
      request.resume();
      response.status(404).json({ ok: false, error: 'answered on the remote listener only, to a linked Glimmervoid' });
      return;
    }
    const bodyText = await readCappedBody(request, CHILD_REQUEST_CAP_BYTES, () => { response.status(413).json({ ok: false, error: 'the request is too large' }); });
    if (bodyText === null) return;
    const parsed = schema.safeParse(parseJsonBody(bodyText));
    const reply = parsed.success ? await act(caller, parsed.data) : NOT_UNDERSTOOD;
    response.setHeader('Cache-Control', 'no-store');
    response.status(reply.status).json(reply.body);
  }

  app.post(MACHINE_CHILDREN_ROUTE, (request, response, next) => {
    answerWith(request, response, MachineSpawnRequest, ({ children, ...caller }, body) => children.spawn(caller, body)).catch(next);
  });

  function mountVerb<Body>(verb: ChildVerb, schema: z.ZodType<Body>, act: (children: HomeChildren, caller: ChildCaller, childId: string, body: Body) => Promise<ChildRouteReply> | ChildRouteReply): void {
    app.post(`${MACHINE_CHILDREN_ROUTE}/:childId/${verb}`, (request, response, next) => {
      const childId = PlacedChildId.safeParse(request.params.childId);
      answerWith(request, response, schema, ({ children, ...caller }, body) => (childId.success ? act(children, caller, childId.data, body) : NOT_UNDERSTOOD)).catch(next);
    });
  }
  mountVerb('send', ChildVerbRequest.send, (children, ...request) => children.send(...request));
  mountVerb('answer', ChildVerbRequest.answer, (children, ...request) => children.answer(...request));
  mountVerb('close', ChildVerbRequest.close, (children, ...request) => children.close(...request));
}

export { mountChildRoutes };
