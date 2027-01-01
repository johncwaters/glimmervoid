import type { Express, NextFunction, Request, Response } from 'express';

import { LINKED_MACHINES_ROUTE, MACHINE_CLI_HANDS_MIN_VERSION, MachineAddRequest, MachineListReply, MachineRemoveRequest, MachineReply, machineForCli, parseMachineCliVersion } from '../../shared/contracts/machines.ts';
import { parseJsonBody, readCappedBody } from '../http-body.ts';
import type { MachineOutcome, MachineRegistry } from './machine-registry.ts';

const MACHINE_REQUEST_CAP_BYTES = 16 * 1024;

type RefuseNonLocalCaller = (request: Request) => string | null;

function mountLinkedMachineRoutes(app: Express, registry: MachineRegistry, refusalOfCaller: RefuseNonLocalCaller): void {
  function refuseCaller(request: Request, response: Response, next: NextFunction): void {
    const refusal = refusalOfCaller(request);
    if (refusal === null) {
      next();
      return;
    }
    request.resume();
    response.status(403).json({ error: refusal });
  }

  async function readRequestBody(request: Request, response: Response): Promise<Record<string, unknown> | null> {
    const body = await readCappedBody(request, MACHINE_REQUEST_CAP_BYTES, () => { response.status(413).json({ error: 'the request is too large' }); });
    return body === null ? null : parseJsonBody(body);
  }

  function answer(request: Request, response: Response, outcome: MachineOutcome): void {
    if (!outcome.ok) {
      response.status(400).json({ error: outcome.error });
      return;
    }
    const { machine, ...linkBack } = MachineReply.parse(outcome);
    response.json({ ...linkBack, machine: machineForCli(machine, request.query.v) });
  }

  async function addMachine(request: Request, response: Response): Promise<void> {
    const body = await readRequestBody(request, response);
    if (body === null) return;
    const added = MachineAddRequest.safeParse(body);
    answer(request, response, added.success ? await registry.add(added.data) : { ok: false, error: 'a machine needs a name, an address and a pairingLink' });
  }

  async function removeMachine(request: Request, response: Response): Promise<void> {
    const body = await readRequestBody(request, response);
    if (body === null) return;
    const removed = MachineRemoveRequest.safeParse(body);
    answer(request, response, removed.success ? await registry.remove(removed.data.name) : { ok: false, error: 'removing a machine needs its name' });
  }

  app.use(LINKED_MACHINES_ROUTE, refuseCaller);
  app.get(LINKED_MACHINES_ROUTE, (request, response) => {
    const { machines } = MachineListReply.parse({ machines: registry.list() });
    const cliVersion = parseMachineCliVersion(request.query.v);
    const visibleMachines = cliVersion >= MACHINE_CLI_HANDS_MIN_VERSION ? machines : machines.filter((machine) => machine.entry.url !== null);
    response.json({ machines: visibleMachines.map((machine) => machineForCli(machine, request.query.v)) });
  });
  app.post(`${LINKED_MACHINES_ROUTE}/add`, (request, response, next) => { addMachine(request, response).catch(next); });
  app.post(`${LINKED_MACHINES_ROUTE}/remove`, (request, response, next) => { removeMachine(request, response).catch(next); });
}

export { mountLinkedMachineRoutes };
export type { RefuseNonLocalCaller };
