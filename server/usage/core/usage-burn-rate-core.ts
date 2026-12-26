import { numberOr } from '../../../shared/coerce.ts';
import type { ModelBurnRate } from '../../../shared/contracts/usage-report.ts';
import type { ModelPrice } from './usage-pricing-core.ts';

const HOUR_MS = 60 * 60 * 1000;
const MIN_SPAN_MS = 60 * 1000;
const MAX_ACTIVE_GAP_MS = 10 * 60 * 1000;

export interface BurnRateSample {
  originId: number;
  model: string;
  timestampMs: number;
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
  costUsd: number | null;
}

interface SpanAccumulator {
  model: string;
  lastTimestampMs: number;
  activeMs: number;
  costUsd: number;
  hasPricedEntry: boolean;
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
}

interface ModelTotals {
  pricedUsd: number;
  pricedHours: number;
}

interface TokenMixTotals {
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
  hours: number;
}

type BurnRatePriceLookup = (model: string) => { price: ModelPrice } | null;

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

function addSampleToSpan(span: SpanAccumulator, sample: BurnRateSample): void {
  const deltaMs = sample.timestampMs - span.lastTimestampMs;
  if (deltaMs > 0) {
    span.activeMs += Math.min(deltaMs, MAX_ACTIVE_GAP_MS);
    span.lastTimestampMs = sample.timestampMs;
  }
  if (sample.costUsd !== null && Number.isFinite(sample.costUsd)) {
    span.costUsd += sample.costUsd;
    span.hasPricedEntry = true;
  }
  span.input += sample.input;
  span.output += sample.output;
  span.cacheCreate += sample.cacheCreate;
  span.cacheRead += sample.cacheRead;
}

function foldSpans(spans: Iterable<SpanAccumulator>): { byModel: Map<string, ModelTotals>; mix: TokenMixTotals } {
  const byModel = new Map<string, ModelTotals>();
  const mix: TokenMixTotals = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, hours: 0 };
  for (const span of spans) {
    const hours = Math.max(span.activeMs, MIN_SPAN_MS) / HOUR_MS;
    mix.input += span.input;
    mix.output += span.output;
    mix.cacheCreate += span.cacheCreate;
    mix.cacheRead += span.cacheRead;
    mix.hours += hours;
    if (!span.hasPricedEntry || span.costUsd <= 0) continue;
    const existing = byModel.get(span.model) ?? { pricedUsd: 0, pricedHours: 0 };
    existing.pricedUsd += span.costUsd;
    existing.pricedHours += hours;
    byModel.set(span.model, existing);
  }
  return { byModel, mix };
}

function estimateFromRateCard(model: string, mix: TokenMixTotals, priceOf: BurnRatePriceLookup): ModelBurnRate | null {
  if (mix.hours <= 0 || mix.input + mix.output <= 0) return null;
  const resolved = priceOf(model);
  if (resolved === null) return null;
  const inputRate = numberOr(resolved.price.input_cost_per_token, null);
  const outputRate = numberOr(resolved.price.output_cost_per_token, null);
  if (inputRate === null || outputRate === null) return null;
  const cacheCreateRate = numberOr(resolved.price.cache_creation_input_token_cost, null) ?? inputRate * 1.25;
  const cacheReadRate = numberOr(resolved.price.cache_read_input_token_cost, null) ?? inputRate * 0.1;
  const usdPerHour = (
    mix.input * inputRate
    + mix.output * outputRate
    + mix.cacheCreate * cacheCreateRate
    + mix.cacheRead * cacheReadRate
  ) / mix.hours;
  if (!Number.isFinite(usdPerHour) || usdPerHour <= 0) return null;
  return { usdPerHour: roundCurrency(usdPerHour), basis: 'rate-card', hours: 0 };
}

export function createBurnRateAccumulator() {
  const spanByPair = new Map<string, SpanAccumulator>();

  function add(sample: BurnRateSample): void {
    if (!sample.model) return;
    const pairKey = `${sample.originId}\0${sample.model}`;
    const existing = spanByPair.get(pairKey);
    if (existing !== undefined) {
      addSampleToSpan(existing, sample);
      return;
    }
    spanByPair.set(pairKey, {
      model: sample.model,
      lastTimestampMs: sample.timestampMs,
      activeMs: 0,
      costUsd: sample.costUsd !== null && Number.isFinite(sample.costUsd) ? sample.costUsd : 0,
      hasPricedEntry: sample.costUsd !== null && Number.isFinite(sample.costUsd),
      input: sample.input,
      output: sample.output,
      cacheCreate: sample.cacheCreate,
      cacheRead: sample.cacheRead,
    });
  }

  function finish(priceOf: BurnRatePriceLookup, candidateModels: readonly string[] = []): Record<string, ModelBurnRate> {
    const { byModel, mix } = foldSpans(spanByPair.values());
    const rates: Record<string, ModelBurnRate> = {};
    for (const [model, totals] of byModel) {
      if (totals.pricedHours <= 0 || totals.pricedUsd <= 0) continue;
      rates[model] = {
        usdPerHour: roundCurrency(totals.pricedUsd / totals.pricedHours),
        basis: 'history',
        hours: roundCurrency(totals.pricedHours),
      };
    }
    for (const model of candidateModels) {
      if (!model || rates[model] !== undefined) continue;
      const estimated = estimateFromRateCard(model, mix, priceOf);
      if (estimated !== null) rates[model] = estimated;
    }
    return rates;
  }

  return { add, finish };
}
