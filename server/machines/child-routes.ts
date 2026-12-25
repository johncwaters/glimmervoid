import type { Express } from 'express';
import type { z } from 'zod';

import { ChildVerbRequest, MACHINE_CHILDREN_ROUTE, MachineSpawnRequest, PlacedChildId } from '../../shared/contracts/machines.ts';
import type { ChildVerb, MachineChildReply } from '../../shared/contracts/machines.ts';
import type { HomeChildren } from '../agent-api/home-children.ts';
import { NOT_A_LINKED_HOME, NOT_UNDERSTOOD } from './linked-home-requests.ts';
import type { AnswerHome, LinkedHome } from './linked-home-requests.ts';

interface ChildRoutesOptions {
  homeChildren: () => HomeChildren | null;
  answerHome: AnswerHome;
}

interface ChildRouteReply {
  status: number;
  body: MachineChildReply;
}

function mountChildRoutes(app: Express, { homeChildren, answerHome }: ChildRoutesOptions): void {
  app.post(MACHINE_CHILDREN_ROUTE, (request, response, next) => {
    answerHome(request, response, MachineSpawnRequest, (home, body) => homeChildren()?.spawn(home, body) ?? NOT_A_LINKED_HOME).catch(next);
  });

  function mountVerb<Body>(verb: ChildVerb, schema: z.ZodType<Body>, act: (children: HomeChildren, home: LinkedHome, childId: string, body: Body) => Promise<ChildRouteReply> | ChildRouteReply): void {
    app.post(`${MACHINE_CHILDREN_ROUTE}/:childId/${verb}`, (request, response, next) => {
      const childId = PlacedChildId.safeParse(request.params.childId);
      answerHome(request, response, schema, (home, body) => {
        const children = homeChildren();
        if (children === null) return NOT_A_LINKED_HOME;
        return childId.success ? act(children, home, childId.data, body) : NOT_UNDERSTOOD;
      }).catch(next);
    });
  }
  mountVerb('send', ChildVerbRequest.send, (children, ...request) => children.send(...request));
  mountVerb('answer', ChildVerbRequest.answer, (children, ...request) => children.answer(...request));
  mountVerb('close', ChildVerbRequest.close, (children, ...request) => children.close(...request));
}

export { mountChildRoutes };
