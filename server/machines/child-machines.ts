import type { z } from 'zod';

import { MACHINE_SESSIONS_ROUTE, MachineChildReply, SESSION_REPLY_PATH_SUFFIX, SessionReplyOutcome } from '../../shared/contracts/machines.ts';
import type { MachineView, SessionReplyRequest } from '../../shared/contracts/machines.ts';
import { askMachine } from './machine-client.ts';
import type { MachineAnswer } from './machine-client.ts';
import type { MachineRegistry } from './machine-registry.ts';

type ChildAnswer = MachineAnswer<MachineChildReply>;

interface ChildMachines {
  readonly events: MachineRegistry['events'];
  views(): MachineView[];
  ensureUp: MachineRegistry['ensureUp'];
  ask(machineId: string, route: string, body: object, timeoutMs: number): Promise<ChildAnswer>;
  replyToSession(machineId: string, sessionId: string, reply: SessionReplyRequest, timeoutMs: number): Promise<MachineAnswer<SessionReplyOutcome>>;
}

function createChildMachines(registry: MachineRegistry): ChildMachines {
  async function askFor<Reply>(replySchema: z.ZodType<Reply>, machineId: string, route: string, body: object, timeoutMs: number): Promise<MachineAnswer<Reply>> {
    const access = registry.frameAccess(machineId);
    if (access === null) return { kind: 'unanswered' };
    registry.noteUse(machineId);
    return askMachine({ machineUrl: access.origin, deviceCookie: access.deviceCookie, homeId: registry.homeId(), route, body, timeoutMs, replySchema });
  }

  return {
    events: registry.events,
    views: () => registry.list(),
    ensureUp: registry.ensureUp,
    ask: (...request) => askFor(MachineChildReply, ...request),
    replyToSession: (machineId, sessionId, reply, timeoutMs) => askFor(SessionReplyOutcome, machineId, `${MACHINE_SESSIONS_ROUTE}/${encodeURIComponent(sessionId)}${SESSION_REPLY_PATH_SUFFIX}`, reply, timeoutMs),
  };
}

export { createChildMachines };
export type { ChildAnswer, ChildMachines };
