import { sendControlRequest } from '../control-ws.ts';

const REPLY_TIMEOUT_MS = 15_000;
const NO_ANSWER_TEXT = 'This dashboard got no answer from its server.';

type FramePathAnswer = { kind: 'path'; path: string } | { kind: 'refused'; reasonText: string } | { kind: 'unanswered'; reasonText: string };

export async function requestMachineFramePath(machineId: string): Promise<FramePathAnswer> {
  try {
    const reply = await sendControlRequest('machine-frame-path', { machineId }, { timeoutMs: REPLY_TIMEOUT_MS });
    if (reply.type !== 'machine-frame-path-result') return { kind: 'unanswered', reasonText: NO_ANSWER_TEXT };
    if (reply.ok && reply.path !== undefined) return { kind: 'path', path: reply.path };
    return { kind: 'refused', reasonText: reply.error ?? NO_ANSWER_TEXT };
  } catch {
    return { kind: 'unanswered', reasonText: NO_ANSWER_TEXT };
  }
}
