import type { IncomingMessage } from 'node:http';

import { LINKED_HOME_HEADER, LINKED_HOME_PROTOCOL_HEADER, MACHINE_LINK_PROTOCOL_VERSION } from '../../shared/contracts/machines.ts';
import type { RequestTrust } from '../core/request-trust.ts';
import { decideMachineProxy, forwardedLocation, isWithheldFromMachine, machineFramePath, machineResponseHeaders, nestedPathRewriteOf, pagePathRewriteOf, preflightAnswerOf } from './core/machine-proxy-core.ts';
import type { FrameViewer } from '../core/frame-capability-core.ts';
import type { HeaderRecord, MachineForwardPlan, PagePathRewrite } from './core/machine-proxy-core.ts';
import { cookieHeaderOf } from './machine-client.ts';
import type { MachineFrameAccess } from './machine-link.ts';
import type { MachineRegistry } from './machine-registry.ts';

interface MachineFramesOptions {
  registry: Pick<MachineRegistry, 'frameAccess' | 'events'>;
  trustOf: (request: IncomingMessage) => RequestTrust;
  isOwner: (request: IncomingMessage) => boolean;
  isDeviceTrusted: (deviceId: string) => boolean;
}

interface MachineForward {
  machineId: string;
  origin: string;
  upstreamUrl: string;
  isStillAllowed: () => boolean;
  isBodyWithheld: boolean;
  responseHeadersOf: (upstreamHeaders: HeaderRecord, statusCode: number | undefined) => HeaderRecord | null;
  pathRewriteOf: (upstreamHeaders: HeaderRecord, statusCode: number | undefined) => PagePathRewrite | null;
}

type MachineAnswer =
  | { action: 'refuse' }
  | { action: 'answer'; status: number; headers: HeaderRecord }
  | { action: 'forward'; forward: MachineForward };

type MachineFramePathOutcome = { ok: true; path: string } | { ok: false; error: string };

interface FrameAsker {
  glimmervoidTrust?: RequestTrust;
  glimmervoidDeviceId?: string | null;
}

interface MachineFrames {
  pathFor(asker: FrameAsker, machineId: string): MachineFramePathOutcome;
  answerOf(request: IncomingMessage, isUpgrade: boolean): MachineAnswer | null;
  keepOpenWhileAllowed(stream: OpenStream, forward: MachineForward): void;
  closeRefused(): void;
  hasOpenForward(machineId: string): boolean;
}

interface OpenStream {
  destroy(): unknown;
  once(event: 'close', listener: () => void): unknown;
}

const REDIRECT_STATUS = 302;
const FOLLOWED_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, REDIRECT_STATUS, 303, 307, 308]);
const NO_CONTENT_STATUS = 204;
const UNKNOWN_VIEWER_ERROR = 'This connection cannot open another machine. Pair this device again.';
const NOT_READY_ERROR = 'That machine is not linked, runs another link version, or its pairing is not ready yet.';

function onlyValueOf(header: string | string[] | undefined): string | undefined {
  return Array.isArray(header) ? header.join(',') : header;
}

function presentAsMachineRequest(request: IncomingMessage, plan: MachineForwardPlan, access: MachineFrameAccess): void {
  for (const name of Object.keys(request.headers)) {
    if (isWithheldFromMachine(name, plan)) delete request.headers[name];
  }
  request.headers.origin = access.origin;
  request.headers[LINKED_HOME_HEADER] = '1';
  request.headers[LINKED_HOME_PROTOCOL_HEADER] = String(MACHINE_LINK_PROTOCOL_VERSION);
  if (plan.nestedScope === null) request.headers.cookie = cookieHeaderOf(access.deviceCookie);
}

function createOpenForwards(): Pick<MachineFrames, 'keepOpenWhileAllowed' | 'closeRefused' | 'hasOpenForward'> {
  const forwardByOpenStream = new Map<OpenStream, MachineForward>();
  return {
    keepOpenWhileAllowed: (stream, forward) => {
      forwardByOpenStream.set(stream, forward);
      stream.once('close', () => { forwardByOpenStream.delete(stream); });
    },
    closeRefused: () => {
      for (const [stream, forward] of forwardByOpenStream) {
        if (!forward.isStillAllowed()) stream.destroy();
      }
    },
    hasOpenForward: (machineId) => [...forwardByOpenStream.values()].some((forward) => forward.machineId === machineId),
  };
}

function createMachineFrames({ registry, trustOf, isOwner, isDeviceTrusted }: MachineFramesOptions): MachineFrames {
  const openForwards = createOpenForwards();

  function viewerOf({ glimmervoidTrust, glimmervoidDeviceId }: FrameAsker): FrameViewer | null {
    if (glimmervoidTrust === 'local') return { kind: 'local' };
    if (glimmervoidTrust !== 'remote' || !glimmervoidDeviceId || !isDeviceTrusted(glimmervoidDeviceId)) return null;
    return { kind: 'device', deviceId: glimmervoidDeviceId };
  }

  function pathFor(asker: FrameAsker, machineId: string): MachineFramePathOutcome {
    const viewer = viewerOf(asker);
    if (viewer === null) return { ok: false, error: UNKNOWN_VIEWER_ERROR };
    const access = registry.frameAccess(machineId);
    return access === null ? { ok: false, error: NOT_READY_ERROR } : { ok: true, path: machineFramePath(access.secret, machineId, viewer) };
  }

  function forwardOf(request: IncomingMessage, plan: MachineForwardPlan, access: MachineFrameAccess): MachineForward {
    const { machineId, viewer } = plan;
    const requestOrigin = request.headers.origin;
    presentAsMachineRequest(request, plan, access);
    return {
      machineId,
      origin: access.origin,
      upstreamUrl: `${plan.upstreamPath}${plan.search}`,
      isStillAllowed: () => registry.frameAccess(machineId)?.secret === access.secret && (viewer.kind === 'local' || isDeviceTrusted(viewer.deviceId)),
      isBodyWithheld: plan.mustRedirectToFrame,
      responseHeadersOf: (upstreamHeaders, statusCode) => {
        const location = forwardedLocation(access.secret, plan, access.origin, onlyValueOf(upstreamHeaders.location));
        if (!plan.mustRedirectToFrame) return machineResponseHeaders(upstreamHeaders, requestOrigin, location, nestedPathRewriteOf(access.secret, plan));
        const isFollowed = location !== null && FOLLOWED_REDIRECT_STATUSES.has(statusCode ?? 0);
        return isFollowed ? machineResponseHeaders({ 'cache-control': 'no-store' }, requestOrigin, location) : null;
      },
      pathRewriteOf: (upstreamHeaders, statusCode) => pagePathRewriteOf(access.secret, plan, upstreamHeaders, statusCode),
    };
  }

  function answerOf(request: IncomingMessage, isUpgrade: boolean): MachineAnswer | null {
    const decision = decideMachineProxy({
      url: request.url ?? '',
      listener: trustOf(request),
      isOwner: isOwner(request),
      isUpgrade,
      fetchMode: onlyValueOf(request.headers['sec-fetch-mode']),
      fetchDest: onlyValueOf(request.headers['sec-fetch-dest']),
    }, { secretOf: (machineId) => registry.frameAccess(machineId)?.secret ?? null, isDeviceTrusted });
    if (decision.action === 'not-a-machine-path') return null;
    if (decision.action === 'refuse' || request.headers[LINKED_HOME_HEADER] !== undefined) return { action: 'refuse' };
    if (decision.action === 'redirect') return { action: 'answer', status: REDIRECT_STATUS, headers: machineResponseHeaders({ 'cache-control': 'no-store' }, request.headers.origin, decision.location) };
    const preflightAnswer = preflightAnswerOf(request);
    if (preflightAnswer !== null) return { action: 'answer', status: NO_CONTENT_STATUS, headers: preflightAnswer };
    const access = registry.frameAccess(decision.plan.machineId);
    return access === null ? { action: 'refuse' } : { action: 'forward', forward: forwardOf(request, decision.plan, access) };
  }

  registry.events.on('stopped', openForwards.closeRefused);
  registry.events.on('change', openForwards.closeRefused);

  return { pathFor, answerOf, ...openForwards };
}

export { createMachineFrames };
export type { MachineForward, MachineFrames };
