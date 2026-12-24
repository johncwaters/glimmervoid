import { sendControlRequest } from '../control-ws.ts';

const LONGEST_WAKE_MS = 330_000;
const NO_ANSWER_TEXT = 'this dashboard got no answer from its server';

export async function requestMachineWake(machineId: string): Promise<string | null> {
  try {
    const reply = await sendControlRequest('wake-machine', { machineId }, { timeoutMs: LONGEST_WAKE_MS });
    if (reply.type !== 'wake-machine-result') return NO_ANSWER_TEXT;
    return reply.ok ? null : reply.error ?? NO_ANSWER_TEXT;
  } catch {
    return NO_ANSWER_TEXT;
  }
}
