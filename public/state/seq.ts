import { createSignal } from 'solid-js';
import type { Accessor } from 'solid-js';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';
import { createSeqTracker } from './seq-core.ts';
import type { SeqTracker, WhenReachedOptions } from './seq-core.ts';

const tracker = createSeqTracker(0);
const trackerByMachineId = new Map<string, SeqTracker>();
const [readSeq, setReadSeq] = createSignal(0);

export const currentSeq: Accessor<number> = readSeq;

export function advanceSeq(nextSeq: number): boolean {
  if (!tracker.advance(nextSeq)) return false;
  setReadSeq(tracker.current());
  return true;
}

export function resetSeq(nextSeq = 0): void {
  tracker.reset(nextSeq);
  setReadSeq(tracker.current());
}

export function machineSeqTracker(machineId: string): SeqTracker {
  const known = trackerByMachineId.get(machineId);
  if (known) return known;
  const created = createSeqTracker(0);
  trackerByMachineId.set(machineId, created);
  return created;
}

export function whenSeqReached(targetSeq: number, options?: WhenReachedOptions, server: ServerKey = HOME_SERVER): Promise<void> {
  const seqTracker = server === HOME_SERVER ? tracker : machineSeqTracker(server);
  return seqTracker.whenReached(targetSeq, options);
}
