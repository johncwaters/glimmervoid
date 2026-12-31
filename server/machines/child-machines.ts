import type { z } from 'zod';

import { MACHINE_CHILDREN_ROUTE, MACHINE_CHILD_SYNC_SUFFIX, MACHINE_SESSIONS_ROUTE, MachineChildReply, SESSION_REPLY_PATH_SUFFIX, SessionReplyOutcome } from '../../shared/contracts/machines.ts';
import type { MachineView, SessionReplyRequest } from '../../shared/contracts/machines.ts';
import { askMachine, uploadMachineFile } from './machine-client.ts';
import type { MachineAnswer } from './machine-client.ts';
import type { MachineRegistry } from './machine-registry.ts';

type ChildAnswer = MachineAnswer<MachineChildReply>;

interface ChildMachines {
  readonly events: MachineRegistry['events'];
  views(): MachineView[];
  ensureUp: MachineRegistry['ensureUp'];
  hasHand?: MachineRegistry['hasHand'];
  handDeviceIdOf?: MachineRegistry['handDeviceIdOf'];
  handLocalAgentsOf?: MachineRegistry['handLocalAgentsOf'];
  handLocalLoginAgentsOf?: MachineRegistry['handLocalLoginAgentsOf'];
  ask(machineId: string, route: string, body: object, timeoutMs: number): Promise<ChildAnswer>;
  uploadBundle(machineId: string, childId: string, filePath: string, sizeBytes: number, timeoutMs: number): Promise<ChildAnswer>;
  replyToSession(machineId: string, sessionId: string, reply: SessionReplyRequest, timeoutMs: number): Promise<MachineAnswer<SessionReplyOutcome>>;
  isDeviceTrusted?(deviceId: string): boolean;
}

function createChildMachines(registry: MachineRegistry, isDeviceTrusted: (deviceId: string) => boolean = () => false): ChildMachines {
  async function askOutbound<Reply>(replySchema: z.ZodType<Reply>, machineId: string, route: string, body: object, timeoutMs: number): Promise<MachineAnswer<Reply>> {
    const access = registry.frameAccess(machineId);
    if (access === null) return { kind: 'unanswered' };
    registry.noteUse(machineId);
    return askMachine({ machineUrl: access.origin, deviceCookie: access.deviceCookie, homeId: registry.homeId(), route, body, timeoutMs, replySchema });
  }

  async function askChild(machineId: string, route: string, body: object, timeoutMs: number): Promise<ChildAnswer> {
    if (registry.hasHand(machineId)) return registry.askHand(machineId, route, body, timeoutMs, MachineChildReply);
    return askOutbound(MachineChildReply, machineId, route, body, timeoutMs);
  }

  async function uploadBundle(machineId: string, childId: string, filePath: string, sizeBytes: number, timeoutMs: number): Promise<ChildAnswer> {
    if (registry.hasHand(machineId)) {
      return registry.uploadBundleToHand({ machineId, childId, filePath, sizeBytes, timeoutMs, replySchema: MachineChildReply });
    }
    const access = registry.frameAccess(machineId);
    if (access === null) return { kind: 'unanswered' };
    registry.noteUse(machineId);
    const route = `${MACHINE_CHILDREN_ROUTE}/${encodeURIComponent(childId)}${MACHINE_CHILD_SYNC_SUFFIX}`;
    return uploadMachineFile({ machineUrl: access.origin, deviceCookie: access.deviceCookie, homeId: registry.homeId(), route, filePath, sizeBytes, timeoutMs, replySchema: MachineChildReply });
  }

  return {
    events: registry.events,
    views: () => registry.list(),
    ensureUp: registry.ensureUp,
    hasHand: registry.hasHand,
    handDeviceIdOf: registry.handDeviceIdOf,
    handLocalAgentsOf: registry.handLocalAgentsOf,
    handLocalLoginAgentsOf: registry.handLocalLoginAgentsOf,
    ask: askChild,
    uploadBundle,
    replyToSession: (machineId, sessionId, reply, timeoutMs) => askOutbound(SessionReplyOutcome, machineId, `${MACHINE_SESSIONS_ROUTE}/${encodeURIComponent(sessionId)}${SESSION_REPLY_PATH_SUFFIX}`, reply, timeoutMs),
    isDeviceTrusted,
  };
}

export { createChildMachines };
export type { ChildAnswer, ChildMachines };
