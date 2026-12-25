import { parentPort, workerData } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';

import { UsageScanRequest, UsageScanSettings } from './core/usage-scan-messages-core.ts';
import type { UsageScanAnswer, UsageScanRequestBody } from './core/usage-scan-messages-core.ts';
import { createLaneMapReader } from './usage-lane-ledger.ts';
import { createUsageScanner } from './usage-scanner.ts';
import { createLaneLog } from '../lanes/lane-log.ts';
import { requestIdOf } from '../worker-requests.ts';
import { setOperatorTimezoneSource } from '../../shared/clock.ts';
import { errorMessage } from '../../shared/text.ts';

interface RequestAnswerer {
  answer(request: UsageScanRequestBody): Promise<Pick<UsageScanAnswer, 'pass' | 'sessionStats' | 'report'>>;
  close(): Promise<void>;
}

function createRequestAnswerer({ lanesPath, ...scannerSettings }: UsageScanSettings): RequestAnswerer {
  const laneLog = createLaneLog({ prefix: '[usage]' });
  const readLaneByKey = createLaneMapReader({ ledgerPath: lanesPath, laneLog });
  const scanner = createUsageScanner({ ...scannerSettings, laneLog });

  async function answer(request: UsageScanRequestBody): ReturnType<RequestAnswerer['answer']> {
    setOperatorTimezoneSource(() => request.timezone);
    if (request.kind === 'pass') return { pass: await scanner.runPass({ scopeDirs: request.scopeDirs }) };
    if (request.kind === 'session-stats') return { sessionStats: await scanner.sessionStats(request.targets) };
    return { report: await scanner.buildReport({ laneByKey: await readLaneByKey() }) };
  }

  return { answer, close: scanner.close };
}

function serve(port: MessagePort): void {
  const { answer } = createRequestAnswerer(UsageScanSettings.parse(workerData));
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
