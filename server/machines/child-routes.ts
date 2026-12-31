import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';

import { ChildVerb, ChildVerbRequest, MACHINE_CHILDREN_ROUTE, MACHINE_CHILD_SYNC_SUFFIX, MachineSpawnRequest, PlacedChildId, WIP_BUNDLE_MAX_BYTES } from '../../shared/contracts/machines.ts';
import type { MachineChildReply } from '../../shared/contracts/machines.ts';
import type { HomeChildren } from '../agent-api/home-children.ts';
import { streamRequestToFile } from '../backend/http/backend-http-uploads.ts';
import { NOT_A_LINKED_HOME, NOT_UNDERSTOOD, linkedHomeOf } from './linked-home-requests.ts';
import type { AnswerHome, LinkedHome, LinkedHomeCheck } from './linked-home-requests.ts';

const SYNC_UPLOAD_TIMEOUT_MS = 30_000;

interface ChildRoutesOptions {
  homeChildren: () => HomeChildren | null;
  answerHome: AnswerHome;
  linkedHomeCheck: LinkedHomeCheck;
}

interface ChildRouteReply {
  status: number;
  body: MachineChildReply;
}

const SYNC_STREAM_ERRORS = {
  'over-cap': { status: 413, error: 'WIP bundle exceeds 8 MiB limit' },
  'write-failed': { status: 500, error: 'could not store WIP bundle' },
  aborted: { status: 400, error: 'WIP bundle upload aborted' },
  'timed-out': { status: 408, error: 'WIP bundle upload timed out' },
} as const;

function respondSync(response: Response, status: number, body: MachineChildReply): void {
  if (response.headersSent || response.destroyed || response.writableEnded) return;
  response.setHeader('Cache-Control', 'no-store');
  response.status(status).json(body);
}

async function receiveReservedBundle(request: Request, response: Response, commit: (savedPath: string, bundleDir: string) => ChildRouteReply): Promise<void> {
  let isAbortedEarly = false;
  const noteEarlyAbort = (): void => { if (!request.complete) isAbortedEarly = true; };
  request.once('aborted', noteEarlyAbort);
  request.once('close', noteEarlyAbort);
  const bundleDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-wip-rx-'));
  request.off('aborted', noteEarlyAbort);
  request.off('close', noteEarlyAbort);
  if (isAbortedEarly || request.destroyed || (request.closed && !request.complete)) {
    await fsp.rm(bundleDir, { recursive: true, force: true });
    respondSync(response, 400, { ok: false, error: 'WIP bundle upload aborted' });
    return;
  }
  const savedPath = path.join(bundleDir, 'wip.bundle');
  const streamed = await streamRequestToFile({ req: request, res: response, savedPath, capBytes: WIP_BUNDLE_MAX_BYTES, maxDurationMs: SYNC_UPLOAD_TIMEOUT_MS });
  if (!streamed.ok) {
    await fsp.rm(bundleDir, { recursive: true, force: true });
    const failure = SYNC_STREAM_ERRORS[streamed.reason];
    respondSync(response, failure.status, { ok: false, error: failure.error });
    return;
  }
  if (streamed.sizeBytes === 0) {
    await fsp.rm(bundleDir, { recursive: true, force: true });
    respondSync(response, 400, { ok: false, error: 'WIP bundle is empty' });
    return;
  }
  const staged = commit(savedPath, bundleDir);
  if (!staged.body.ok) await fsp.rm(bundleDir, { recursive: true, force: true });
  respondSync(response, staged.status, staged.body);
}

async function handleSyncUpload(
  request: Request,
  response: Response,
  { homeChildren, linkedHomeCheck }: Pick<ChildRoutesOptions, 'homeChildren' | 'linkedHomeCheck'>,
): Promise<void> {
  const home = linkedHomeOf(request, linkedHomeCheck.deviceIdOf(request));
  const children = homeChildren();
  if (!linkedHomeCheck.isRemoteRequest(request) || home === null || children === null) {
    request.resume();
    respondSync(response, NOT_A_LINKED_HOME.status, NOT_A_LINKED_HOME.body as MachineChildReply);
    return;
  }
  const childId = PlacedChildId.safeParse(request.params.childId);
  if (!childId.success) {
    request.resume();
    respondSync(response, NOT_UNDERSTOOD.status, NOT_UNDERSTOOD.body as MachineChildReply);
    return;
  }
  const reserved = children.reserveSyncSlot(home, childId.data);
  if (!reserved.ok) {
    request.resume();
    respondSync(response, reserved.reply.status, reserved.reply.body);
    return;
  }
  try {
    await receiveReservedBundle(request, response, reserved.reservation.commit);
  } finally {
    reserved.reservation.release();
  }
}

type ChildVerbTarget = Pick<HomeChildren, 'send' | 'answer' | 'close'>;

function dispatchChildVerb(
  children: ChildVerbTarget,
  home: LinkedHome,
  childId: string,
  verb: ChildVerb,
  rawBody: unknown,
): Promise<ChildRouteReply> | ChildRouteReply {
  switch (verb) {
    case 'send': {
      const parsed = ChildVerbRequest.send.safeParse(rawBody);
      return parsed.success ? children.send(home, childId, parsed.data) : NOT_UNDERSTOOD as ChildRouteReply;
    }
    case 'answer': {
      const parsed = ChildVerbRequest.answer.safeParse(rawBody);
      return parsed.success ? children.answer(home, childId, parsed.data) : NOT_UNDERSTOOD as ChildRouteReply;
    }
    case 'close': {
      const parsed = ChildVerbRequest.close.safeParse(rawBody);
      return parsed.success ? children.close(home, childId, parsed.data) : NOT_UNDERSTOOD as ChildRouteReply;
    }
  }
}

function mountChildRoutes(app: Express, { homeChildren, answerHome, linkedHomeCheck }: ChildRoutesOptions): void {
  app.post(MACHINE_CHILDREN_ROUTE, (request, response, next) => {
    answerHome(request, response, MachineSpawnRequest, (home, body) => homeChildren()?.spawn(home, body) ?? NOT_A_LINKED_HOME).catch(next);
  });

  app.post(`${MACHINE_CHILDREN_ROUTE}/:childId${MACHINE_CHILD_SYNC_SUFFIX}`, (request, response, next) => {
    handleSyncUpload(request, response, { homeChildren, linkedHomeCheck }).catch(next);
  });

  for (const verb of ChildVerb.options) {
    app.post(`${MACHINE_CHILDREN_ROUTE}/:childId/${verb}`, (request, response, next) => {
      const childId = PlacedChildId.safeParse(request.params.childId);
      answerHome(request, response, z.record(z.string(), z.unknown()), (home, body) => {
        const children = homeChildren();
        if (children === null) return NOT_A_LINKED_HOME;
        return childId.success ? dispatchChildVerb(children, home, childId.data, verb, body) : NOT_UNDERSTOOD;
      }).catch(next);
    });
  }
}

export { dispatchChildVerb, mountChildRoutes };
