import { Worker } from 'node:worker_threads';

import { UsageScanReply } from './core/usage-scan-messages-core.ts';
import type { LiveSessionStats, UsageScanAnswer, UsageScanPass, UsageScanReport, UsageScanRequestBody, UsageScanSettings } from './core/usage-scan-messages-core.ts';
import type { LaneLog } from '../lanes/lane-log.ts';
import { usageScanWorkerPath } from '../runtime-paths.ts';
import { createWorkerRequests } from '../worker-requests.ts';
import { clock } from '../../shared/clock.ts';

interface UsageScanClient {
  runPass(request: { scopeDirs: string[] | null }): Promise<UsageScanPass>;
  sessionStats(targets: { vendor: string; sessionId: string }[]): Promise<Map<string, LiveSessionStats>>;
  report(): Promise<UsageScanReport>;
  close(): Promise<void>;
}

function presentAnswer<Part>(part: Part | undefined, partName: string): Part {
  if (part === undefined) throw new Error(`the usage scan answered without its ${partName}`);
  return part;
}

function createUsageScanClient({ settings, laneLog }: { settings: UsageScanSettings; laneLog: Pick<LaneLog, 'debugNote'> }): UsageScanClient {
  const { request, stop } = createWorkerRequests<UsageScanRequestBody, UsageScanAnswer>({
    workerLabel: 'the usage scan',
    startWorker: () => new Worker(usageScanWorkerPath, { workerData: settings }),
    parseReply: (message) => UsageScanReply.safeParse(message).data ?? null,
  });

  async function runPass({ scopeDirs }: { scopeDirs: string[] | null }): Promise<UsageScanPass> {
    const answer = await request({ kind: 'pass', timezone: clock.timezone(), scopeDirs });
    const pass = presentAnswer(answer.pass, 'pass');
    laneLog.debugNote(() => 'pass complete', () => ({ files: pass.files, entries: pass.entries, newEntries: pass.newEntries, durationMs: pass.durationMs, outcome: pass.outcome }));
    return pass;
  }

  async function sessionStats(targets: { vendor: string; sessionId: string }[]): Promise<Map<string, LiveSessionStats>> {
    const answer = await request({ kind: 'session-stats', timezone: clock.timezone(), targets });
    return presentAnswer(answer.sessionStats, 'session stats');
  }

  async function report(): Promise<UsageScanReport> {
    const answer = await request({ kind: 'report', timezone: clock.timezone() });
    return presentAnswer(answer.report, 'report');
  }

  return { runPass, sessionStats, report, close: stop };
}

export { createUsageScanClient };
export type { UsageScanClient };
