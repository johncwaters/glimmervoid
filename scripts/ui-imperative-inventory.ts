import { readFrozenPathPrefixesByFeature } from '../tests/helpers/frozen-paths.ts';
import { RATCHET_BUCKETS, bucketOfPath } from '../tests/helpers/ratchet-buckets.ts';
import type { Buckets } from '../tests/helpers/ratchet-buckets.ts';
import { readTracked, trackedFiles } from '../tests/helpers/tracked-files.ts';

export interface ImperativeCallCounts {
  el: number;
  addEventListener: number;
}

export type ImperativeCountsByPath = Record<string, ImperativeCallCounts>;

export const PUBLIC_UI_SOURCE_PATTERN = /^public\/.*\.tsx?$/;

const DOM_HELPERS_NAMED_IMPORT_PATTERN = /\bimport\s*\{([^}]*)\}\s*from\s*['"][^'"]*\/dom-helpers(?:\.ts)?['"]/g;
const DOM_HELPERS_NAMESPACE_IMPORT_PATTERN = /\bimport\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s*from\s*['"][^'"]*\/dom-helpers(?:\.ts)?['"]/g;
const ADD_EVENT_LISTENER_CALL_PATTERN = /(?:\baddEventListener|\[\s*['"`]addEventListener['"`]\s*\])\s*\(/g;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function elBuilderNamesIn(sourceText: string): string[] {
  const builderNames = ['el'];
  for (const match of sourceText.matchAll(DOM_HELPERS_NAMED_IMPORT_PATTERN)) {
    for (const specifier of (match[1] ?? '').split(',')) {
      const aliasMatch = /^\s*el\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(specifier);
      if (aliasMatch?.[1]) builderNames.push(aliasMatch[1]);
    }
  }
  for (const match of sourceText.matchAll(DOM_HELPERS_NAMESPACE_IMPORT_PATTERN)) {
    if (match[1]) builderNames.push(`${match[1]}.el`);
  }
  return builderNames;
}

function elCallPatternFor(builderName: string): RegExp {
  const leadingGuard = builderName.includes('.') ? '(?<![\\w$.])' : '(?<![\\w$.])(?<!\\bfunction\\s+)';
  return new RegExp(`${leadingGuard}${escapeRegExp(builderName)}\\s*(?:<[^<>()]*>\\s*)?\\(`, 'g');
}

const CONVERSION_QUEUE_ROWS: readonly { row: number; label: string; includes: (repoPath: string) => boolean; planElCount: number }[] = [
  { row: 1, label: 'public/session-card/ (not terminal.ts)', includes: (repoPath) => repoPath.startsWith('public/session-card/') && repoPath !== 'public/session-card/terminal.ts', planElCount: 117 },
  { row: 2, label: 'public/focus-view/', includes: (repoPath) => repoPath.startsWith('public/focus-view/'), planElCount: 20 },
  { row: 3, label: 'public/onboarding/', includes: (repoPath) => repoPath.startsWith('public/onboarding/'), planElCount: 61 },
  { row: 4, label: 'public/hooks-panel.ts', includes: (repoPath) => repoPath === 'public/hooks-panel.ts', planElCount: 38 },
  { row: 5, label: 'public/packs/', includes: (repoPath) => repoPath.startsWith('public/packs/'), planElCount: 72 },
  { row: 6, label: 'public/secrets/', includes: (repoPath) => repoPath.startsWith('public/secrets/'), planElCount: 47 },
  {
    row: 7,
    label: 'public/dialogs.ts, attention-banner.ts, health-monitor.ts, trace-panel.ts',
    includes: (repoPath) => ['public/dialogs.ts', 'public/attention-banner.ts', 'public/health-monitor.ts', 'public/trace-panel.ts'].includes(repoPath),
    planElCount: 56,
  },
  { row: 8, label: 'public/phone/', includes: (repoPath) => repoPath.startsWith('public/phone/'), planElCount: 35 },
];

export function countImperativeCalls(sourceText: string): ImperativeCallCounts {
  return {
    el: elBuilderNamesIn(sourceText).reduce((total, builderName) => total + (sourceText.match(elCallPatternFor(builderName)) ?? []).length, 0),
    addEventListener: (sourceText.match(ADD_EVENT_LISTENER_CALL_PATTERN) ?? []).length,
  };
}

export function collectImperativeCounts(): ImperativeCountsByPath {
  const countsByPath: ImperativeCountsByPath = {};
  for (const repoPath of trackedFiles(PUBLIC_UI_SOURCE_PATTERN).sort()) {
    const counts = countImperativeCalls(readTracked(repoPath));
    if (counts.el === 0 && counts.addEventListener === 0) continue;
    countsByPath[repoPath] = counts;
  }
  return countsByPath;
}

export function bucketedImperativeCounts(countsByPath: Readonly<ImperativeCountsByPath>): Buckets<ImperativeCountsByPath> {
  const prefixesByFeature = readFrozenPathPrefixesByFeature();
  const buckets: Buckets<ImperativeCountsByPath> = { pending: {}, frozen: {}, excluded: {} };
  for (const [repoPath, counts] of Object.entries(countsByPath)) buckets[bucketOfPath(repoPath, prefixesByFeature)][repoPath] = counts;
  return buckets;
}

function recordedLiteralOf(buckets: Buckets<ImperativeCountsByPath>): string {
  const lines = ['const RECORDED_IMPERATIVE_COUNTS: Buckets<ImperativeCountsByPath> = {'];
  for (const bucket of RATCHET_BUCKETS) {
    lines.push(`  ${bucket}: {`);
    for (const [repoPath, counts] of Object.entries(buckets[bucket])) {
      lines.push(`    '${repoPath}': { el: ${counts.el}, addEventListener: ${counts.addEventListener} },`);
    }
    lines.push('  },');
  }
  lines.push('};');
  return `${lines.join('\n')}\n`;
}

function conversionQueueReportOf(pendingCounts: Readonly<ImperativeCountsByPath>): string {
  return CONVERSION_QUEUE_ROWS.map(({ row, label, includes, planElCount }) => {
    const elCount = Object.entries(pendingCounts)
      .filter(([repoPath]) => includes(repoPath))
      .reduce((sum, [, counts]) => sum + counts.el, 0);
    return `L6.2 row ${row} ${label}: el( ${elCount} (plan ${planElCount})`;
  }).join('\n');
}

if (import.meta.main) {
  const buckets = bucketedImperativeCounts(collectImperativeCounts());
  if (process.argv.includes('--queue')) {
    process.stdout.write(`${conversionQueueReportOf(buckets.pending)}\n`);
  }
  if (!process.argv.includes('--queue')) {
    process.stdout.write(recordedLiteralOf(buckets));
  }
}
