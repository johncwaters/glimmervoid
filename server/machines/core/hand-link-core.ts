import {
  ChildVerb,
  HAND_LINK_WIRE_PROFILE,
  HandMachineName,
  HandWireFrame,
  MACHINE_CHILDREN_ROUTE,
  MACHINE_CHILD_SYNC_SUFFIX,
  MACHINE_HAND_ROUTE,
  MachineViewEntry,
  PlacedChildId,
  WIP_BUNDLE_MAX_BYTES,
} from '../../../shared/contracts/machines.ts';
import type { MachineFeedFrame, SessionSummary } from '../../../shared/contracts/machines.ts';
import { isPlainSessionId } from '../../../shared/session-link.ts';
import { parseJsonRecord } from '../../core/json-core.ts';
import { PAIR_PATH_PREFIX } from '../../core/request-trust.ts';
import { machineIdFromName } from './machine-link-core.ts';

type HandLinkPhase = 'connecting' | 'authenticating' | 'connected' | 'reconnecting' | 'revoked' | 'closed';

type HandLinkTransitionEvent =
  | 'ws_opened'
  | 'dial_failed'
  | 'hello_accepted'
  | 'pairing_revoked'
  | 'protocol_or_name_refused'
  | 'ws_closed'
  | 'replaced_by_same_device'
  | 'backoff_elapsed'
  | 'stopped';

const HAND_TRANSITIONS: Readonly<Record<HandLinkPhase, Readonly<Partial<Record<HandLinkTransitionEvent, HandLinkPhase>>>>> = Object.freeze({
  connecting: { ws_opened: 'authenticating', dial_failed: 'reconnecting', pairing_revoked: 'revoked', protocol_or_name_refused: 'closed', replaced_by_same_device: 'closed', stopped: 'closed' },
  authenticating: { hello_accepted: 'connected', pairing_revoked: 'revoked', protocol_or_name_refused: 'closed', replaced_by_same_device: 'closed', ws_closed: 'reconnecting', stopped: 'closed' },
  connected: { ws_closed: 'reconnecting', pairing_revoked: 'revoked', protocol_or_name_refused: 'closed', replaced_by_same_device: 'closed', stopped: 'closed' },
  reconnecting: { backoff_elapsed: 'connecting', pairing_revoked: 'revoked', protocol_or_name_refused: 'closed', replaced_by_same_device: 'closed', stopped: 'closed' },
  revoked: { stopped: 'closed' },
  closed: {},
});

const STRICT_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const PAIRING_LINK_PATH = new RegExp(`^${PAIR_PATH_PREFIX}([^/]+)/?$`);

type HandRpcTarget =
  | { kind: 'spawn' }
  | { kind: 'sync'; childId: string }
  | { kind: 'verb'; childId: string; verb: ChildVerb };

interface HandChunkProgress {
  nextSeq: number;
  receivedBytes: number;
  expectedBytes: number | null;
}

type DecodedHandChunk =
  | { ok: true; bytes: Buffer; nextProgress: HandChunkProgress }
  | { ok: false; status: number; error: string };

function nextHandLinkPhase(phase: HandLinkPhase, event: HandLinkTransitionEvent): HandLinkPhase {
  return HAND_TRANSITIONS[phase][event] ?? phase;
}

function parseHandWireFrame(rawText: string): HandWireFrame | null {
  const record = parseJsonRecord(rawText);
  if (record === null) return null;
  const parsed = HandWireFrame.safeParse(record);
  return parsed.success ? parsed.data : null;
}

function parseHandRpcTarget(route: string): HandRpcTarget | null {
  if (route === MACHINE_CHILDREN_ROUTE) return { kind: 'spawn' };
  const prefix = `${MACHINE_CHILDREN_ROUTE}/`;
  if (!route.startsWith(prefix)) return null;
  const tail = route.slice(prefix.length);
  const slashIndex = tail.indexOf('/');
  if (slashIndex <= 0 || tail.indexOf('/', slashIndex + 1) !== -1) return null;
  const rawChildId = tail.slice(0, slashIndex);
  const suffix = tail.slice(slashIndex);
  const childId = PlacedChildId.safeParse(rawChildId);
  if (!childId.success) return null;
  if (suffix === MACHINE_CHILD_SYNC_SUFFIX) return { kind: 'sync', childId: childId.data };
  const verb = ChildVerb.safeParse(suffix.slice(1));
  return verb.success ? { kind: 'verb', childId: childId.data, verb: verb.data } : null;
}

function decodeStrictBase64(encoded: string): Buffer | null {
  if (encoded.length === 0) return Buffer.alloc(0);
  if (encoded.length > HAND_LINK_WIRE_PROFILE.maxChunkBase64Chars || encoded.length % 4 !== 0) return null;
  if (!STRICT_BASE64_PATTERN.test(encoded)) return null;
  return Buffer.from(encoded, 'base64');
}

function decodeHandChunk(
  chunk: Extract<HandWireFrame, { type: 'rpc-chunk' }>,
  progress: HandChunkProgress,
): DecodedHandChunk {
  if (chunk.seq !== progress.nextSeq || chunk.seq >= HAND_LINK_WIRE_PROFILE.maxChunksPerRpc) {
    return { ok: false, status: 400, error: 'WIP bundle chunk sequence is invalid' };
  }
  const bytes = decodeStrictBase64(chunk.dataBase64);
  if (bytes === null || bytes.length > HAND_LINK_WIRE_PROFILE.chunkBytes) {
    return { ok: false, status: 400, error: 'WIP bundle chunk payload is invalid' };
  }
  const receivedBytes = progress.receivedBytes + bytes.length;
  if (receivedBytes > WIP_BUNDLE_MAX_BYTES) {
    return { ok: false, status: 413, error: 'WIP bundle exceeds 8 MiB limit' };
  }
  if (chunk.isLast && receivedBytes === 0) {
    return { ok: false, status: 400, error: 'WIP bundle is empty' };
  }
  if (chunk.isLast && progress.expectedBytes !== null && receivedBytes !== progress.expectedBytes) {
    return { ok: false, status: 400, error: 'WIP bundle size did not match expected bytes' };
  }
  return { ok: true, bytes, nextProgress: { nextSeq: progress.nextSeq + 1, receivedBytes, expectedBytes: progress.expectedBytes } };
}

function handEntryFromHello(name: string): MachineViewEntry | null {
  if (!HandMachineName.safeParse(name).success) return null;
  const id = machineIdFromName(name);
  const parsed = MachineViewEntry.safeParse({
    id,
    name,
    url: null,
    wakeCommand: null,
    sleepCommand: null,
    wakeDeadlineSeconds: null,
    idleSleepMinutes: null,
  });
  return parsed.success ? parsed.data : null;
}

function normalizeHomeOrigin(address: string): string | null {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`;
  const parsed = URL.parse(withScheme);
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return null;
  return parsed.origin;
}

function handWebSocketUrlOf(homeOrigin: string): string {
  const handUrl = new URL(MACHINE_HAND_ROUTE, homeOrigin);
  handUrl.protocol = handUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  return handUrl.href;
}

function handPairingTokenOf(pairingLink: string): string | null {
  const parsed = URL.parse(pairingLink);
  return parsed === null ? null : PAIRING_LINK_PATH.exec(parsed.pathname)?.[1] ?? null;
}

function handCredentialKey(homeOrigin: string, machineName: string): string {
  return `${encodeURIComponent(homeOrigin)}::${machineIdFromName(machineName)}`;
}

function withoutForeignHandRows(frame: MachineFeedFrame): MachineFeedFrame {
  const isOwnRow = ({ id }: SessionSummary): boolean => isPlainSessionId(id);
  return frame.type === 'summary' ? { ...frame, sessions: frame.sessions.filter(isOwnRow) } : { ...frame, changed: frame.changed.filter(isOwnRow) };
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let truncated = '';
  let byteCount = 0;
  for (const character of text) {
    const charBytes = Buffer.byteLength(character, 'utf8');
    if (byteCount + charBytes > maxBytes) break;
    truncated += character;
    byteCount += charBytes;
  }
  return truncated;
}

export {
  decodeHandChunk,
  handCredentialKey,
  handEntryFromHello,
  handPairingTokenOf,
  handWebSocketUrlOf,
  nextHandLinkPhase,
  normalizeHomeOrigin,
  parseHandRpcTarget,
  parseHandWireFrame,
  truncateUtf8Bytes,
  withoutForeignHandRows,
};
export type { HandChunkProgress, HandLinkPhase, HandLinkTransitionEvent };
