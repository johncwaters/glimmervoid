import { z } from 'zod';

export const LinkedMachineState = z.enum(['connected', 'waking', 'asleep', 'reconnecting', 'unreachable', 'needs-update']);
export type LinkedMachineState = z.infer<typeof LinkedMachineState>;

const AgentMachineRow = z.object({
  name: z.string(),
  state: LinkedMachineState,
  liveSessionCount: z.number().int().nullable(),
  memoryAvailableMb: z.number().nullable(),
}).strict();

export const AgentMachinesReply = z.object({ ok: z.literal(true), machines: z.array(AgentMachineRow), note: z.string() }).strict();
