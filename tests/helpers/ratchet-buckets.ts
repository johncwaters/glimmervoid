import path from 'node:path';
import { frozenFeatureOfPath } from './frozen-paths.ts';
import type { FrozenPathPrefixesByFeature } from './frozen-paths.ts';

export const RATCHET_BUCKETS = ['pending', 'frozen', 'excluded'] as const;
export type RatchetBucket = (typeof RATCHET_BUCKETS)[number];
export type Buckets<Value> = { pending: Value; frozen: Value; excluded: Value };
export const ACTION_RATCHET_BUCKETS = [...RATCHET_BUCKETS, 'unsent'] as const;
export type ActionRatchetBucket = (typeof ACTION_RATCHET_BUCKETS)[number];
export type ActionBuckets<Value> = Buckets<Value> & { unsent: Value };
export const SOCKET_RATCHET_BUCKETS = [...RATCHET_BUCKETS, 'unread'] as const;
export type SocketRatchetBucket = (typeof SOCKET_RATCHET_BUCKETS)[number];
export type SocketBuckets<Value> = Buckets<Value> & { unread: Value };

export const LOCAL_STORE_IMPORT_REASONS: Readonly<Record<string, string>> = {
  'public/boot/client-errors.ts': 'runs before the collection store exists',
  'public/boot/connection-screen.ts': 'runs before the collection store exists',
  'public/notifications.ts': 'claims a notification across tabs, which a collection of one tab cannot',
  'public/your-day-tip.ts': 'claims a tip across tabs, which a collection of one tab cannot',
  'public/ui/store-signal.ts': 'is the adapter over the local store itself',
  'public/ui-prefs.ts': 'holds local preferences of this browser with no server state',
  'public/review/review-reader.ts': 'holds the diff layout, a local preference with no server state',
};

export const FROZEN_STORE_REASONS: Readonly<Record<string, string>> = {
  'public/github/github-prs-store.ts': 'the frozen public/github/team-review-store.ts subscribes to it',
  'public/github/my-prs-store.ts': 'the frozen public/github/review-queue-store.ts subscribes to it',
};

export const UNREAD_SOCKET_REASONS: Readonly<Record<string, string>> = {
  'public/action-status.ts': 'sends the type its caller names, one of a closed union, and a frozen panel is one of those callers',
  'public/app.ts': 'hands the sender to the frozen usage store, which owns the message',
  'public/github/my-prs-panel.ts': 'sends one of a closed union of frozen review item types',
  'public/packs/pack-bridge-host.ts': 'sends the panel action type a pack chose, one of the parsed request enum',
  'public/review/review-reader.ts': 'sends one of a closed union of frozen review types, left as team review code',
  'public/whiteboard/board-store.ts': 'sends one of a closed union of whiteboard types, on the drag and ink path',
};

export interface BucketMeasure {
  entries: number;
  total: number;
}

export const BUCKET_RULE_FILE = 'tests/helpers/ratchet-buckets.ts';

const BOARD_RENDERER_PREFIXES = ['boardgl', 'boardcanvaspainter', 'boardpaintworker', 'boardpaintprotocol', 'boardflowlayer', 'renderer', 'paintworker'];
const SESSION_CARD_TERMINAL_PREFIXES = ['terminal', 'xterm', 'touchscroll', 'touchselect', 'selectionmirror', 'webgl'];
const ROOT_TERMINAL_TOKENS = new Set(['renderscheduler', 'terminalcolorreport']);
const CHAT_FEED_PREFIXES = ['chatfeed', 'sticktobottom'];

function normalizeToken(raw: string): string {
  return raw.toLowerCase().replace(/\.tsx?$/, '').replace(/-/g, '');
}

function subpathTokensOf(lowerPath: string): string[] {
  return lowerPath.split('/').slice(2).map(normalizeToken);
}

function anyTokenStartsWith(tokens: readonly string[], prefixes: readonly string[]): boolean {
  return tokens.some((token) => prefixes.some((prefix) => token.startsWith(prefix)));
}

function excludedAreaInFolder(topSegment: string, lowerPath: string): string | null {
  const tokens = subpathTokensOf(lowerPath);
  if (topSegment === 'whiteboard' && anyTokenStartsWith(tokens, BOARD_RENDERER_PREFIXES)) return 'board renderer and paint worker';
  if (topSegment === 'whiteboard' && normalizeToken(path.posix.basename(lowerPath)).endsWith('store')) return 'board tile stores';
  if (topSegment === 'session-card' && anyTokenStartsWith(tokens, SESSION_CARD_TERMINAL_PREFIXES)) return 'xterm terminal';
  if (topSegment === 'chat' && anyTokenStartsWith(tokens, CHAT_FEED_PREFIXES)) return 'chat feed';
  if (topSegment === 'doc-editor') return 'doc editor';
  return null;
}

export function excludedAreaOfPath(repoPath: string): string | null {
  const lowerPath = repoPath.toLowerCase();
  if (!lowerPath.startsWith('public/')) return null;
  const segments = lowerPath.split('/');
  if (segments.length > 2) return excludedAreaInFolder(segments[1] ?? '', lowerPath);
  const rootToken = normalizeToken(segments[1] ?? '');
  if (ROOT_TERMINAL_TOKENS.has(rootToken)) return 'xterm terminal';
  if (rootToken === 'tracestore') return 'trace feed';
  return null;
}

export function bucketOfPath(repoPath: string, prefixesByFeature: FrozenPathPrefixesByFeature): RatchetBucket {
  if (frozenFeatureOfPath(repoPath, prefixesByFeature) !== null) return 'frozen';
  if (excludedAreaOfPath(repoPath) !== null) return 'excluded';
  return 'pending';
}

export function bucketOfLocalStoreImport(repoPath: string, prefixesByFeature: FrozenPathPrefixesByFeature): RatchetBucket {
  if (Object.hasOwn(LOCAL_STORE_IMPORT_REASONS, repoPath)) return 'excluded';
  return bucketOfPath(repoPath, prefixesByFeature);
}

export function bucketOfStoreModule(repoPath: string, prefixesByFeature: FrozenPathPrefixesByFeature): RatchetBucket {
  if (Object.hasOwn(FROZEN_STORE_REASONS, repoPath)) return 'frozen';
  return bucketOfPath(repoPath, prefixesByFeature);
}

export function measureOf(value: readonly string[] | Readonly<Record<string, number>>): BucketMeasure {
  if (Array.isArray(value)) return { entries: value.length, total: value.length };
  const counts = Object.values(value as Readonly<Record<string, number>>);
  return { entries: counts.length, total: counts.reduce((sum, count) => sum + count, 0) };
}

function describeMeasure(measure: BucketMeasure): string {
  return `${measure.entries} entries, total ${measure.total}`;
}

function isSameMeasure(left: BucketMeasure, right: BucketMeasure): boolean {
  return left.entries === right.entries && left.total === right.total;
}

export function bucketMeasureViolations(
  listName: string,
  measured: Buckets<BucketMeasure> & { unsent?: BucketMeasure; unread?: BucketMeasure },
  recorded: Buckets<BucketMeasure> & { unsent?: BucketMeasure; unread?: BucketMeasure },
  recordedIn: string,
): string[] {
  const violations: string[] = [];
  const pendingNow = measured.pending;
  const pendingRecorded = recorded.pending;
  const pendingGrew = pendingNow.entries > pendingRecorded.entries || pendingNow.total > pendingRecorded.total;
  if (pendingGrew) {
    violations.push(`${listName}.pending grew to ${describeMeasure(pendingNow)} from ${describeMeasure(pendingRecorded)}: pending only shrinks, so write the new code the state or Solid way instead of recording it`);
  }
  if (!pendingGrew && !isSameMeasure(pendingNow, pendingRecorded)) {
    violations.push(`${listName}.pending is now ${describeMeasure(pendingNow)}: lower its recorded measure in ${recordedIn} from ${describeMeasure(pendingRecorded)}`);
  }
  for (const bucket of ['frozen', 'excluded'] as const) {
    if (isSameMeasure(measured[bucket], recorded[bucket])) continue;
    violations.push(`${listName}.${bucket} is ${describeMeasure(measured[bucket])}, recorded ${describeMeasure(recorded[bucket])}: ${bucket} is exact and changes only with tests/gates/frozen-paths.json, FROZEN_MESSAGE_CONTRACT_FILES in tests/helpers/frozen-paths.ts, or the bucket rules in ${BUCKET_RULE_FILE} and scripts/state-inventory.ts`);
  }
  const unreadNow = measured.unread ?? { entries: 0, total: 0 };
  if (recorded.unread !== undefined && !isSameMeasure(unreadNow, recorded.unread)) {
    violations.push(`${listName}.unread is ${describeMeasure(unreadNow)}, recorded ${describeMeasure(recorded.unread)}: unread is exact, the calls whose type is no literal at the call, so this gate cannot read their class and an empty pending does not mean none of them sends a mutating type; write the type as a literal, or use an action`);
  }
  if (recorded.unsent === undefined) return violations;
  const unsentNow = measured.unsent ?? { entries: 0, total: 0 };
  if (!isSameMeasure(unsentNow, recorded.unsent)) {
    violations.push(`${listName}.unsent is ${describeMeasure(unsentNow)}, recorded ${describeMeasure(recorded.unsent)}: unsent is exact, a mutating type no file under public/ sends; a type that gains a dashboard sender moves to pending and needs its action, and one that loses its last sender needs its recorded measure changed in the same review`);
  }
  return violations;
}

export function bucketedList(entries: readonly string[], bucketOf: (entry: string) => RatchetBucket): Buckets<string[]> {
  const buckets: Buckets<string[]> = { pending: [], frozen: [], excluded: [] };
  for (const entry of entries) buckets[bucketOf(entry)].push(entry);
  return buckets;
}

export function bucketedActionList(entries: readonly string[], bucketOf: (entry: string) => ActionRatchetBucket): ActionBuckets<string[]> {
  const buckets: ActionBuckets<string[]> = { pending: [], frozen: [], excluded: [], unsent: [] };
  for (const entry of entries) buckets[bucketOf(entry)].push(entry);
  return buckets;
}

export function bucketedRecord<Value>(record: Readonly<Record<string, Value>>, bucketOf: (key: string) => RatchetBucket): Buckets<Record<string, Value>> {
  const buckets: Buckets<Record<string, Value>> = { pending: {}, frozen: {}, excluded: {} };
  for (const [key, value] of Object.entries(record)) buckets[bucketOf(key)][key] = value;
  return buckets;
}
