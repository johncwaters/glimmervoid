import type { ModelBurnRate } from '#shared/contracts/usage-report.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { requestUsageReport, subscribeUsage, usageSnapshot } from '../usage/usage-store.ts';
import { formatBurnRateLabel } from './model-picker-core.ts';

const burnRatesSignal = createSyncedSignal<Readonly<Record<string, ModelBurnRate>> | null>(
  usageSnapshot().report?.burnRates ?? null,
);

let isSubscribed = false;
let hasRequestedColdReport = false;

function ensureBurnRateSubscription(): void {
  if (!isSubscribed) {
    isSubscribed = true;
    subscribeUsage((change) => {
      if (change !== 'report') return;
      burnRatesSignal.update(usageSnapshot().report?.burnRates ?? null);
    });
  }
  if (!hasRequestedColdReport && usageSnapshot().report === null) {
    hasRequestedColdReport = true;
    requestUsageReport();
  }
}

export function modelBurnRateTextOf(modelId: string): string | null {
  ensureBurnRateSubscription();
  return formatBurnRateLabel(burnRatesSignal.read()?.[modelId]);
}
