import { parentPort, workerData } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';

import { UsageScanRequest, UsageScanSettings } from './core/usage-scan-messages-core.ts';
import type { UsageScanAnswer, UsageScanPass, UsageScanReport, UsageScanRequestBody } from './core/usage-scan-messages-core.ts';
import { createLaneMapReader } from './usage-lane-ledger.ts';
import { createUsageScanner } from './usage-scanner.ts';
import { createLaneLog } from '../lanes/lane-log.ts';
import type { LaneLogger } from '../lanes/lane-log.ts';
import { requestIdOf } from '../worker-requests.ts';
import { setOperatorTimezoneSource } from '../../shared/clock.ts';
import { errorMessage } from '../../shared/text.ts';

type ReplyFields = Pick<UsageScanAnswer, 'pass' | 'sessionStats' | 'report'>;

const WORKER_LOGGER: Required<LaneLogger> = console;

function createRequestAnswerer({ priceByModel, lanesPath, ...scannerSettings }: UsageScanSettings): (request: UsageScanRequestBody) => Promise<ReplyFields> {
  let laneByKey: ReadonlyMap<string, string> = new Map();
  let hasReadHistory = false;
  const readLaneByKey = createLaneMapReader({ ledgerPath: lanesPath, laneLog: createLaneLog({ prefix: '[usage]' }) });
  const scanner = createUsageScanner({ ...scannerSettings, pricingTable: priceByModel, laneMap: () => laneByKey, logger: WORKER_LOGGER });
  const hasBudget = scannerSettings.budget.dailyUsd !== null || scannerSettings.budget.monthlyUsd !== null;

  async function readHistoryFirst(): Promise<void> {
    if (hasReadHistory) return;
    await scanner.runPass();
    hasReadHistory = true;
  }

  async function runPass(scopeDirs: string[] | null): Promise<UsageScanPass> {
    const { outcome, files, entries, newEntries, ioFailures, durationMs, generationRollup } = await scanner.runPass({ scopeDirs });
    hasReadHistory = true;
    return {
      outcome, files, entries, newEntries, ioFailures, durationMs, generationRollup,
      codexRateLimits: scanner.latestCodexRateLimits(),
      codexAccountRateLimits: scanner.drainCodexRateLimits(),
      budgetSpend: hasBudget ? scanner.budgetSpend() : null,
    };
  }

  async function buildReport(): Promise<UsageScanReport> {
    laneByKey = await readLaneByKey();
    const { ts, tz, ranges, coverage, budget, pricing, scan: { resolutionError, ...scan } } = scanner.buildReport();
    return { ts, tz, ranges, coverage, budget, missingModels: pricing.missing, scan, resolutionError };
  }

  return async (request) => {
    setOperatorTimezoneSource(() => request.timezone);
    if (request.kind === 'pass') return { pass: await runPass(request.scopeDirs) };
    await readHistoryFirst();
    if (request.kind === 'session-stats') return { sessionStats: scanner.liveSessionStats(request.targets) };
    return { report: await buildReport() };
  };
}

function serve(port: MessagePort): void {
  const answer = createRequestAnswerer(UsageScanSettings.parse(workerData));
  port.on('message', (message: unknown) => {
    const parsed = UsageScanRequest.safeParse(message);
    if (!parsed.success) {
      port.postMessage({ requestId: requestIdOf(message) ?? -1, ok: false, error: 'the usage scan refused a malformed request' });
      return;
    }
    const { requestId, ...request } = parsed.data;
    answer(request).then(
      (fields) => port.postMessage({ requestId, ok: true, ...fields }),
      (error: unknown) => port.postMessage({ requestId, ok: false, error: errorMessage(error) }),
    );
  });
}

if (parentPort) serve(parentPort);

export { createRequestAnswerer };
