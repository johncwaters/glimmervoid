import path from 'node:path';

import { isLoopbackHostname } from '../../../shared/loopback-hosts.ts';
import { isPathInside } from '../../../shared/paths.ts';

interface ProcNetListener {
  port: number;
  inode: string;
  uid: number;
}

interface OsListeningSocket {
  port: number;
  pid: number | null;
}

interface AttributedListeningSocket {
  port: number;
  pid: number | null;
  cwd: string | null;
  commandLine: string | null;
  isDescendantOfSession: boolean;
  isOpaqueForeignListener: boolean;
}

interface WindowsProcessRow {
  pid: number;
  ppid: number;
  commandLine: string;
}

interface CandidatePortSelectionInput {
  listeners: readonly AttributedListeningSocket[];
  ptyPorts: readonly number[];
  sessionRoots: readonly string[];
  excludedPorts: readonly number[];
  excludedPids: readonly number[];
  isWindows: boolean;
}

const MIN_TCP_PORT = 1;
const MAX_TCP_PORT = 65535;
const PROC_TCP_LISTEN_STATE = '0A';
const DEFAULT_MAX_ANCESTOR_HOPS = 64;
const LINEAR_TERMINAL_ESCAPE_PATTERN = /\x1b\][^\x07\x1b]{0,512}(?:\x07|\x1b\\)|\x1b\[[0-?]{0,32}[ -/]{0,16}[@-~]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const HTTP_HOST_PORT_PATTERN = /\bhttp:\/\/(\[[0-9a-fA-F:.]{1,45}\]|[a-zA-Z0-9.-]{1,64}):(\d{1,5})(?=[/?#\s"'<>)\]},;]|$)/gi;
const WINDOWS_NETSTAT_LINE = /^\s*TCP\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s*$/i;
const WINDOWS_NON_LISTENING_STATES = new Set([
  'ESTABLISHED',
  'TIME_WAIT',
  'CLOSE_WAIT',
  'SYN_SENT',
  'SYN_RECEIVED',
  'FIN_WAIT_1',
  'FIN_WAIT_2',
  'LAST_ACK',
  'CLOSING',
  'BOUND',
]);
const CMDLINE_BEFORE_BOUNDARY = new Set(['', ' ', '\t', '"', "'", '=']);
const CMDLINE_AFTER_BOUNDARY = new Set(['', ' ', '\t', '"', "'", '/', '\\', ';', ',']);

function parseValidPort(portText: string, radix: 10 | 16 = 10): number | null {
  const pattern = radix === 16 ? /^[0-9a-fA-F]+$/ : /^\d+$/;
  if (!pattern.test(portText)) return null;
  const port = Number.parseInt(portText, radix);
  return Number.isSafeInteger(port) && port >= MIN_TCP_PORT && port <= MAX_TCP_PORT ? port : null;
}

function isReachableHost(rawHost: string): boolean {
  const normalized = rawHost.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (normalized === '*' || normalized === '0.0.0.0' || normalized === '::' || normalized === '::ffff:127.0.0.1') return true;
  return isLoopbackHostname(normalized);
}

function isReachableProcIpv4Hex(hexAddress: string, isLittleEndian: boolean): boolean {
  if (!/^[0-9a-fA-F]{8}$/.test(hexAddress)) return false;
  const upper = hexAddress.toUpperCase();
  const loopbackHex = isLittleEndian ? '0100007F' : '7F000001';
  return upper === '00000000' || upper === loopbackHex;
}

function isReachableProcIpv6Hex(hexAddress: string, isLittleEndian: boolean): boolean {
  if (!/^[0-9a-fA-F]{32}$/.test(hexAddress)) return false;
  const upper = hexAddress.toUpperCase();
  if (upper === '00000000000000000000000000000000') return true;
  const loopbackHex = isLittleEndian
    ? '00000000000000000000000001000000'
    : '00000000000000000000000000000001';
  if (upper === loopbackHex) return true;
  const mappedLoopbackHex = isLittleEndian
    ? '0000000000000000FFFF00000100007F'
    : '00000000000000000000FFFF7F000001';
  return upper === mappedLoopbackHex;
}

function parseProcNetTcp(content: string, { isIpv6, isLittleEndian }: { isIpv6: boolean; isLittleEndian: boolean }): ProcNetListener[] {
  const listeners: ProcNetListener[] = [];
  for (const rawLine of content.split('\n')) {
    const tokens = rawLine.trim().split(/\s+/);
    if (tokens.length < 10 || tokens[3]?.toUpperCase() !== PROC_TCP_LISTEN_STATE) continue;
    const localEndpoint = tokens[1] ?? '';
    const colonIndex = localEndpoint.indexOf(':');
    if (colonIndex <= 0) continue;
    const hexAddress = localEndpoint.slice(0, colonIndex);
    const port = parseValidPort(localEndpoint.slice(colonIndex + 1), 16);
    const uid = Number(tokens[7]);
    const inode = tokens[9] ?? '';
    if (port === null || !Number.isSafeInteger(uid) || uid < 0 || !/^\d+$/.test(inode) || inode === '0') continue;
    const isReachable = isIpv6
      ? isReachableProcIpv6Hex(hexAddress, isLittleEndian)
      : isReachableProcIpv4Hex(hexAddress, isLittleEndian);
    if (!isReachable) continue;
    listeners.push({ port, inode, uid });
  }
  return listeners;
}

function parseHostPort(endpoint: string): { host: string; port: number } | null {
  const cleaned = endpoint.trim().replace(/\s+\(LISTEN\)$/i, '');
  const colonIndex = cleaned.lastIndexOf(':');
  if (colonIndex <= 0) return null;
  const port = parseValidPort(cleaned.slice(colonIndex + 1));
  if (port === null) return null;
  return { host: cleaned.slice(0, colonIndex), port };
}

function parseLsofListeners(output: string): OsListeningSocket[] {
  const listeners: OsListeningSocket[] = [];
  let currentPid: number | null = null;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('p')) {
      const parsedPid = Number(line.slice(1));
      currentPid = Number.isSafeInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
      continue;
    }
    if (!line.startsWith('n') || currentPid === null) continue;
    const endpoint = line.slice(1);
    if (endpoint.includes('->')) continue;
    const hostPort = parseHostPort(endpoint);
    if (hostPort === null || !isReachableHost(hostPort.host)) continue;
    listeners.push({ port: hostPort.port, pid: currentPid });
  }
  return listeners;
}

function parseWindowsNetstatListeners(output: string): OsListeningSocket[] {
  const listeners: OsListeningSocket[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = WINDOWS_NETSTAT_LINE.exec(line);
    if (match === null) continue;
    const localEndpoint = match[1] ?? '';
    const foreignEndpoint = match[2] ?? '';
    const stateUpper = (match[3] ?? '').toUpperCase();
    const pid = Number(match[4]);
    const isListening = stateUpper === 'LISTENING'
      || ((foreignEndpoint === '0.0.0.0:0' || foreignEndpoint === '[::]:0') && !WINDOWS_NON_LISTENING_STATES.has(stateUpper));
    if (!isListening || !Number.isSafeInteger(pid) || pid <= 0) continue;
    const hostPort = parseHostPort(localEndpoint);
    if (hostPort === null || !isReachableHost(hostPort.host)) continue;
    listeners.push({ port: hostPort.port, pid });
  }
  return listeners;
}

function toWindowsProcessRow(entry: unknown): WindowsProcessRow | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const record = entry as Record<string, unknown>;
  const pid = Number(record.ProcessId);
  const ppid = Number(record.ParentProcessId ?? 0);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return {
    pid,
    ppid: Number.isSafeInteger(ppid) && ppid >= 0 ? ppid : 0,
    commandLine: typeof record.CommandLine === 'string' ? record.CommandLine : '',
  };
}

function parseWindowsProcessRows(jsonText: string): WindowsProcessRow[] {
  const trimmed = jsonText.trim();
  if (trimmed === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  return entries.map(toWindowsProcessRow).filter((row): row is WindowsProcessRow => row !== null);
}

function extractPtyLoopbackPorts(ptyText: string): number[] {
  const cleaned = ptyText.replace(LINEAR_TERMINAL_ESCAPE_PATTERN, '');
  const ports = new Set<number>();
  for (const match of cleaned.matchAll(HTTP_HOST_PORT_PATTERN)) {
    const host = match[1] ?? '';
    const portText = match[2] ?? '';
    if (!isReachableHost(host)) continue;
    const port = parseValidPort(portText);
    if (port !== null) ports.add(port);
  }
  return [...ports];
}

function isDescendantPid(
  pid: number,
  ancestorPid: number,
  parentByPid: ReadonlyMap<number, number>,
  excludedPids: readonly number[],
  maxHops: number = DEFAULT_MAX_ANCESTOR_HOPS,
): boolean {
  if (pid === ancestorPid) return false;
  const excludedPidSet = new Set(excludedPids);
  const visited = new Set<number>([pid]);
  let currentPid = parentByPid.get(pid) ?? 0;
  for (let hop = 1; hop <= maxHops; hop += 1) {
    if (currentPid === ancestorPid) return true;
    if (currentPid <= 1 || excludedPidSet.has(currentPid) || visited.has(currentPid)) return false;
    visited.add(currentPid);
    currentPid = parentByPid.get(currentPid) ?? 0;
  }
  return false;
}

function isFilesystemRoot(directory: string): boolean {
  const trimmed = directory.trim();
  if (trimmed === '') return true;
  if (/^[a-zA-Z]:[\\/]*$/.test(trimmed)) return true;
  const posixNormalized = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  return path.posix.dirname(posixNormalized) === posixNormalized;
}

function isWindowsPathInside(parent: string, child: string): boolean {
  const resolvedParent = path.win32.resolve(parent).toLowerCase();
  const resolvedChild = path.win32.resolve(child).toLowerCase();
  const relative = path.win32.relative(resolvedParent, resolvedChild);
  if (relative === '') return true;
  if (path.win32.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith('..\\');
}

function isCwdInsideSessionRoots(cwd: string, sessionRoots: readonly string[], isWindows: boolean): boolean {
  if (isWindows) return sessionRoots.some((root) => isWindowsPathInside(root, cwd));
  return sessionRoots.some((root) => isPathInside(root, cwd, { allowEqual: true, foldCase: false }));
}

function commandLineReferencesRoot(commandLine: string, sessionRoots: readonly string[]): boolean {
  const normalizedCommand = commandLine.replace(/\\/g, '/').toLowerCase();
  for (const root of sessionRoots) {
    const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (normalizedRoot === '') continue;
    let searchFrom = 0;
    while (searchFrom <= normalizedCommand.length - normalizedRoot.length) {
      const matchIndex = normalizedCommand.indexOf(normalizedRoot, searchFrom);
      if (matchIndex === -1) break;
      const charBefore = matchIndex === 0 ? '' : (normalizedCommand[matchIndex - 1] ?? '');
      const charAfter = normalizedCommand[matchIndex + normalizedRoot.length] ?? '';
      if (CMDLINE_BEFORE_BOUNDARY.has(charBefore) && CMDLINE_AFTER_BOUNDARY.has(charAfter)) return true;
      searchFrom = matchIndex + 1;
    }
  }
  return false;
}

function isDirectlyAttributed(listener: AttributedListeningSocket, usableRoots: readonly string[], isWindows: boolean): boolean {
  if (listener.isDescendantOfSession) return true;
  if (listener.cwd !== null && isCwdInsideSessionRoots(listener.cwd, usableRoots, isWindows)) return true;
  if (isWindows && listener.commandLine !== null && commandLineReferencesRoot(listener.commandLine, usableRoots)) return true;
  return false;
}

function isCompatiblePtyListener(listener: AttributedListeningSocket, usableRoots: readonly string[], isWindows: boolean): boolean {
  if (listener.isOpaqueForeignListener) return true;
  if (listener.cwd !== null && isCwdInsideSessionRoots(listener.cwd, usableRoots, isWindows)) return true;
  if (isWindows && listener.commandLine !== null && commandLineReferencesRoot(listener.commandLine, usableRoots)) return true;
  return false;
}

function selectSessionCandidatePorts({
  listeners,
  ptyPorts,
  sessionRoots,
  excludedPorts,
  excludedPids,
  isWindows,
}: CandidatePortSelectionInput): number[] {
  const usableRoots = sessionRoots.filter((root) => !isFilesystemRoot(root));
  const excludedPortSet = new Set(excludedPorts);
  const excludedPidSet = new Set(excludedPids);
  const activeListeners = listeners.filter((listener) => !excludedPortSet.has(listener.port) && (listener.pid === null || !excludedPidSet.has(listener.pid)));
  const candidatePorts = new Set<number>();

  for (const listener of activeListeners) {
    if (isDirectlyAttributed(listener, usableRoots, isWindows)) candidatePorts.add(listener.port);
  }

  for (const ptyPort of ptyPorts) {
    if (excludedPortSet.has(ptyPort) || candidatePorts.has(ptyPort)) continue;
    const portListeners = activeListeners.filter((listener) => listener.port === ptyPort);
    if (portListeners.length === 0) continue;
    if (portListeners.every((listener) => isCompatiblePtyListener(listener, usableRoots, isWindows))) candidatePorts.add(ptyPort);
  }

  return [...candidatePorts].sort((leftPort, rightPort) => leftPort - rightPort);
}

export {
  extractPtyLoopbackPorts,
  isCwdInsideSessionRoots,
  isDescendantPid,
  isFilesystemRoot,
  parseLsofListeners,
  parseProcNetTcp,
  parseWindowsNetstatListeners,
  parseWindowsProcessRows,
  selectSessionCandidatePorts,
};
export type { AttributedListeningSocket, ProcNetListener };
