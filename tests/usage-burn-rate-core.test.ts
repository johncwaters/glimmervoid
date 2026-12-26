import './helpers/isolate-home.ts';

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createBurnRateAccumulator } from '../server/usage/core/usage-burn-rate-core.ts';
import { openUsageStore } from '../server/usage/usage-store.ts';
import { formatBurnRateLabel } from '../public/add-session/model-picker-core.ts';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

const SILENT_LOG = {
  note() {},
  warn() {},
  warnOnce() {},
  debugNote() {},
};

const TEST_PRICES = new Map<string, { key: string; price: Record<string, number> }>([
  ['claude-sonnet-4-6', { key: 'claude-sonnet-4-6', price: { input_cost_per_token: 0.000003, output_cost_per_token: 0.000015 } }],
  ['claude-opus-4-6', { key: 'claude-opus-4-6', price: { input_cost_per_token: 0.000015, output_cost_per_token: 0.000075 } }],
]);

describe('usage burn rate store streaming', () => {
  it('streams active spans from SQLite with 10-minute gap caps and rate-card fallback', () => {
    const store = openUsageStore({
      storeFile: null,
      priceOf: (model) => TEST_PRICES.get(model) ?? null,
      laneLog: SILENT_LOG,
    });
    try {
      store.inOneCommit(() => {
        for (const [index, timestampMs] of [
          [0, 0],
          [1, 5 * MINUTE_MS],
          [2, 5 * MINUTE_MS + 4 * HOUR_MS],
        ] as const) {
          store.add({
            identity: `id-${index}`,
            messageId: null,
            vendor: 'claude',
            sessionId: 'sess-1',
            project: 'proj',
            cwd: '/tmp/proj',
            model: 'claude-sonnet-4-6',
            timestampMs,
            input: 100_000,
            output: 10_000,
            cacheCreation5m: 0,
            cacheCreation1h: 0,
            cacheCreate: 0,
            cacheRead: 0,
            speed: null,
            isSidechain: false,
            reportedCostUSD: 0.5,
          });
        }
      });

      const accumulator = createBurnRateAccumulator();
      store.streamBurnRateSamples((sample) => accumulator.add(sample));
      const rates = accumulator.finish(
        (model) => TEST_PRICES.get(model) ?? null,
        ['claude-opus-4-6'],
      );

      assert.deepEqual(rates['claude-sonnet-4-6'], {
        usdPerHour: 6,
        basis: 'history',
        hours: 0.25,
      });
      assert.equal(rates['claude-opus-4-6']?.basis, 'rate-card');
      assert.equal(rates['claude-opus-4-6']?.hours, 0);
      assert.ok((rates['claude-opus-4-6']?.usdPerHour ?? 0) > 0);
      assert.equal(formatBurnRateLabel(rates['claude-sonnet-4-6']), '~$6.00/hr');
      assert.equal(formatBurnRateLabel({ usdPerHour: 4.2, basis: 'rate-card', hours: 0 }), '~$4.20/hr (est.)');
    } finally {
      store.close();
    }
  });
});
