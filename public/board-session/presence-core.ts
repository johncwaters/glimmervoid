import type { TraceRecord } from '#shared/contracts/trace.ts';
import type { Board } from '#shared/contracts/whiteboard.ts';
import type { Rect } from '#shared/whiteboard-layout-core.ts';
import { fileEditsOf, shownPathOf } from '#shared/file-edits-core.ts';
import { REPO_PATH_MAX_CHARS } from '#shared/contracts/control/board-session-messages.ts';
import { collapsedFrameIdByBoxIdOf } from '../whiteboard/wire-paths-core.ts';

interface AgentPaths {
  readPaths: readonly string[];
  editedPaths: readonly string[];
}

interface SubagentPaths extends AgentPaths {
  workedPath: string | null;
}

export interface Presence extends AgentPaths {
  workedPath: string | null;
  turnWorkedPath: string | null;
  namedPaths: readonly string[];
  pathsBySubagentId: ReadonlyMap<string, SubagentPaths>;
  sentMessages: readonly SentMessage[];
}

interface SentMessage {
  toSessionId: string;
  at: number;
}

interface TouchedPath {
  path: string;
  isEdit: boolean;
  marksWorkedPath: boolean;
}

type ToolCallRecord = Extract<TraceRecord, { kind: 'tool_call' }>;
type ToolKind = NonNullable<ToolCallRecord['toolKind']>;

interface PathSets {
  readPaths: Set<string>;
  editedPaths: Set<string>;
}

interface SubagentPathSets extends PathSets {
  workedPath: string | null;
}

type ShellRedirect = 'out' | 'in' | 'text';

interface ShellWord {
  text: string;
  redirect: ShellRedirect | null;
}

const MAX_NAMED_PATHS = 20;
const MAX_SENT_MESSAGES = 20;
const MAX_COMMAND_PATHS = 50;
const MAX_AGENT_TURN_PATHS = 200;
const NAMED_PATH = /(?:^|[\s`'"([])(\/?(?:[\w.@-]+\/)+[\w.@-]*)/g;
const TRAILING_PUNCTUATION = /[.,:;)]+$/;
const SHELL_PATH_WORD = /^[\w.@+~/-]+$/;
const SHELL_FD_PREFIX = /^(?:\d+|&)$/;
const SHELL_FD_TARGET = /^(?:\d+|-)$/;
const HEREDOC_START = /<<-?[ \t]*(['"]?)([\w.-]+)\1/y;
const LOCATED_EDIT_KINDS: ReadonlySet<ToolKind> = new Set(['edit', 'delete', 'move']);
const LOCATED_READ_KINDS: ReadonlySet<ToolKind> = new Set(['read', 'search']);
const SHELL_COMMAND_FIELDS = ['command', 'CommandLine'] as const;
const SHELL_WRAPPER_FLAG = /^-\w*c$/;
const SHELL_ASSIGNMENT = /^\w+=/;
const SHELL_PREFIX_WORDS: ReadonlySet<string> = new Set(['sudo', 'command', 'exec', 'env', 'nohup', 'time', '{', '!', 'if', 'then', 'do', 'else', 'while', 'until']);
const EDITING_SHELL_COMMANDS: ReadonlySet<string> = new Set(['tee', 'mv', 'rm']);
const SED_IN_PLACE_FLAG = /^(?:-[a-zA-Z]*i|--in-place)/;
const SED_SCRIPT_FLAGS: ReadonlySet<string> = new Set(['-e', '-f', '--expression', '--file']);

export const NO_PRESENCE: Presence = { workedPath: null, turnWorkedPath: null, namedPaths: [], readPaths: [], editedPaths: [], pathsBySubagentId: new Map(), sentMessages: [] };

function cleanedPathOf(rawPath: string): string | null {
  const cleanedPath = rawPath.replace(TRAILING_PUNCTUATION, '').replace(/^\.\//, '');
  if (cleanedPath.length === 0 || cleanedPath.length > REPO_PATH_MAX_CHARS || cleanedPath.endsWith('/') || cleanedPath.includes('://')) return null;
  return cleanedPath;
}

function namedPathsOf(replyText: string): string[] {
  const namedPaths = new Set<string>();
  for (const match of replyText.matchAll(NAMED_PATH)) {
    const namedPath = cleanedPathOf(match[1] ?? '');
    if (namedPath === null || namedPath.startsWith('/')) continue;
    namedPaths.add(namedPath);
    if (namedPaths.size === MAX_NAMED_PATHS) break;
  }
  return [...namedPaths];
}

function normalizedPathOf(path: string): string {
  const isAbsolute = path.startsWith('/');
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    const canClimb = parts.length > 0 && parts.at(-1) !== '..';
    if (part === '..' && canClimb) {
      parts.pop();
      continue;
    }
    if (part === '..' && isAbsolute) continue;
    parts.push(part);
  }
  return `${isAbsolute ? '/' : ''}${parts.join('/')}`;
}

function isOutsidePath(tracedPath: string): boolean {
  return tracedPath.startsWith('/') || tracedPath.startsWith('~') || tracedPath === '..' || tracedPath.startsWith('../');
}

function closingDoubleQuoteIndexOf(command: string, openingIndex: number): number {
  for (let index = openingIndex + 1; index < command.length; index += 1) {
    if (command[index] === '\\') {
      index += 1;
      continue;
    }
    if (command[index] === '"') return index;
  }
  return command.length;
}

function indexAfterHeredocBodies(command: string, newlineIndex: number, delimiters: readonly string[]): number {
  let lineStart = newlineIndex + 1;
  for (const delimiter of delimiters) {
    while (lineStart < command.length) {
      const lineEnd = command.indexOf('\n', lineStart);
      const nextLineStart = lineEnd === -1 ? command.length : lineEnd + 1;
      const line = command.slice(lineStart, lineEnd === -1 ? command.length : lineEnd);
      lineStart = nextLineStart;
      if (line.trim() === delimiter) break;
    }
  }
  return lineStart - 1;
}

function shellSegmentsOf(command: string): ShellWord[][] {
  const segments: ShellWord[][] = [];
  let words: ShellWord[] = [];
  let wordText: string | null = null;
  let pendingRedirect: ShellRedirect | null = null;
  let heredocDelimiters: string[] = [];
  const flushWord = () => {
    if (wordText === null) return;
    words.push({ text: wordText, redirect: pendingRedirect });
    wordText = null;
    pendingRedirect = null;
  };
  const endSegment = () => {
    flushWord();
    pendingRedirect = null;
    if (words.length > 0) segments.push(words);
    words = [];
  };
  const startRedirect = (redirect: ShellRedirect) => {
    if (wordText !== null && SHELL_FD_PREFIX.test(wordText)) wordText = null;
    flushWord();
    pendingRedirect = redirect;
  };
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] ?? '';
    const nextCharacter = command[index + 1] ?? '';
    if (character === "'") {
      const closingIndex = command.indexOf("'", index + 1);
      const quoteEnd = closingIndex === -1 ? command.length : closingIndex;
      wordText = `${wordText ?? ''}${command.slice(index + 1, quoteEnd)}`;
      index = quoteEnd;
      continue;
    }
    if (character === '"') {
      const quoteEnd = closingDoubleQuoteIndexOf(command, index);
      wordText = `${wordText ?? ''}${command.slice(index + 1, quoteEnd).replace(/\\(["\\$`])/g, '$1')}`;
      index = quoteEnd;
      continue;
    }
    if (character === '\\' && nextCharacter === '\n') {
      flushWord();
      index += 1;
      continue;
    }
    if (character === '\\') {
      wordText = `${wordText ?? ''}${nextCharacter}`;
      index += 1;
      continue;
    }
    if (character === '#' && wordText === null) {
      const lineEnd = command.indexOf('\n', index);
      index = (lineEnd === -1 ? command.length : lineEnd) - 1;
      continue;
    }
    if (character === ' ' || character === '\t') {
      flushWord();
      continue;
    }
    if (character === '\n') {
      endSegment();
      index = indexAfterHeredocBodies(command, index, heredocDelimiters);
      heredocDelimiters = [];
      continue;
    }
    if (character === ';' || character === '(' || character === ')') {
      endSegment();
      continue;
    }
    if (character === '|') {
      endSegment();
      if (nextCharacter === '|' || nextCharacter === '&') index += 1;
      continue;
    }
    if (character === '&' && nextCharacter === '>') {
      wordText = `${wordText ?? ''}${character}`;
      continue;
    }
    if (character === '&') {
      endSegment();
      if (nextCharacter === '&') index += 1;
      continue;
    }
    if (character === '>') {
      startRedirect('out');
      if (nextCharacter === '>' || nextCharacter === '|' || nextCharacter === '&') index += 1;
      continue;
    }
    if (character === '<' && command.startsWith('<<<', index)) {
      startRedirect('text');
      index += 2;
      continue;
    }
    if (character === '<' && nextCharacter === '<') {
      startRedirect('text');
      HEREDOC_START.lastIndex = index;
      const heredocStart = HEREDOC_START.exec(command);
      pendingRedirect = null;
      if (heredocStart !== null) heredocDelimiters.push(heredocStart[2] ?? '');
      index = heredocStart === null ? index + 1 : index + heredocStart[0].length - 1;
      continue;
    }
    if (character === '<') {
      startRedirect('in');
      if (nextCharacter === '&' || nextCharacter === '>') index += 1;
      continue;
    }
    wordText = `${wordText ?? ''}${character}`;
  }
  endSegment();
  return segments;
}

function shellWordPathOf(word: string, workingDirectory: string | null): string | null {
  if (word.startsWith('-')) return null;
  const cleanedPath = cleanedPathOf(word);
  if (cleanedPath === null || !SHELL_PATH_WORD.test(cleanedPath)) return null;
  const shownPath = shownPathOf(normalizedPathOf(cleanedPath), workingDirectory);
  return shownPath.length === 0 ? null : shownPath;
}

function commandNameOf(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}

function sedFileWordsOf(argumentWords: readonly string[]): string[] {
  const hasScriptFlag = argumentWords.some((word) => SED_SCRIPT_FLAGS.has(word));
  const fileWords: string[] = [];
  let isScriptSkipped = hasScriptFlag;
  for (let index = 0; index < argumentWords.length; index += 1) {
    const word = argumentWords[index] ?? '';
    if (SED_SCRIPT_FLAGS.has(word)) {
      index += 1;
      continue;
    }
    if (word.startsWith('-')) continue;
    if (!isScriptSkipped) {
      isScriptSkipped = true;
      continue;
    }
    fileWords.push(word);
  }
  return fileWords;
}

function commandPathsOf(commandWords: readonly string[], workingDirectory: string | null): TouchedPath[] {
  const firstCommandIndex = commandWords.findIndex((word) => !SHELL_ASSIGNMENT.test(word) && !SHELL_PREFIX_WORDS.has(word));
  if (firstCommandIndex === -1) return [];
  const commandWord = commandWords[firstCommandIndex] ?? '';
  const commandName = commandNameOf(commandWord);
  const argumentWords = commandWords.slice(firstCommandIndex + 1);
  const pathsOf = (words: readonly string[]) => words.flatMap((word) => shellWordPathOf(word, workingDirectory) ?? []);
  const touchedOf = (path: string, isEdit: boolean): TouchedPath => ({ path, isEdit, marksWorkedPath: isEdit });
  if (commandName === 'sed') {
    const isInPlace = argumentWords.some((word) => SED_IN_PLACE_FLAG.test(word));
    return pathsOf(sedFileWordsOf(argumentWords)).map((path) => touchedOf(path, isInPlace));
  }
  if (EDITING_SHELL_COMMANDS.has(commandName)) return pathsOf(argumentWords).map((path) => touchedOf(path, true));
  if (commandName === 'cp') {
    const copiedPaths = pathsOf(argumentWords);
    return copiedPaths.map((path, index) => touchedOf(path, index === copiedPaths.length - 1));
  }
  const readWords = commandWord.includes('/') ? [commandWord, ...argumentWords] : argumentWords;
  return pathsOf(readWords).map((path) => touchedOf(path, false));
}

function redirectedPathOf(word: ShellWord, workingDirectory: string | null): TouchedPath | null {
  if (word.redirect === 'text' || SHELL_FD_TARGET.test(word.text) || normalizedPathOf(word.text).startsWith('/dev/')) return null;
  const path = shellWordPathOf(word.text, workingDirectory);
  return path === null ? null : { path, isEdit: word.redirect === 'out', marksWorkedPath: false };
}

function segmentPathsOf(segment: readonly ShellWord[], workingDirectory: string | null): TouchedPath[] {
  const commandWords = segment.flatMap((word) => word.redirect === null ? [word.text] : []);
  const redirectedPaths = segment.flatMap((word) => word.redirect === null ? [] : redirectedPathOf(word, workingDirectory) ?? []);
  return [...commandPathsOf(commandWords, workingDirectory), ...redirectedPaths];
}

function shellPathsOf(command: string, workingDirectory: string | null): TouchedPath[] {
  const touchedPaths: TouchedPath[] = [];
  for (const segment of shellSegmentsOf(command)) {
    touchedPaths.push(...segmentPathsOf(segment, workingDirectory));
    if (touchedPaths.length >= MAX_COMMAND_PATHS) return touchedPaths.slice(0, MAX_COMMAND_PATHS);
  }
  return touchedPaths;
}

function shellCommandOf(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return null;
  const command: unknown = SHELL_COMMAND_FIELDS.map((field) => Reflect.get(input, field)).find((value) => value !== undefined);
  if (typeof command === 'string') return command;
  if (!Array.isArray(command) || !command.every((word) => typeof word === 'string')) return null;
  const wrappedCommand = command.length === 3 && SHELL_WRAPPER_FLAG.test(command[1] ?? '') ? command[2] : null;
  return wrappedCommand ?? command.join(' ');
}

function locatedPathsOf(record: ToolCallRecord, workingDirectory: string | null): TouchedPath[] {
  const { toolKind, locations } = record;
  if (toolKind === undefined || locations === undefined) return [];
  const isEdit = LOCATED_EDIT_KINDS.has(toolKind);
  if (!isEdit && !LOCATED_READ_KINDS.has(toolKind)) return [];
  return locations.map((location) => ({ path: shownPathOf(normalizedPathOf(location.path), workingDirectory), isEdit, marksWorkedPath: true }));
}

function isPatchInput(input: unknown): boolean {
  return typeof input === 'object' && input !== null && typeof Reflect.get(input, 'changes') === 'object';
}

function inputPathsOf(record: ToolCallRecord, workingDirectory: string | null): TouchedPath[] {
  const isPatch = isPatchInput(record.input);
  return fileEditsOf(record.input, workingDirectory).map((edit) => ({ path: edit.path, isEdit: edit.hasLineCounts || isPatch, marksWorkedPath: true }));
}

function commandPathsOfRecord(record: ToolCallRecord, workingDirectory: string | null): TouchedPath[] {
  if (record.toolKind !== undefined && record.toolKind !== 'execute') return [];
  const command = shellCommandOf(record.input);
  return command === null ? [] : shellPathsOf(command, workingDirectory);
}

function touchedPathsOf(record: ToolCallRecord, workingDirectory: string | null, keepsOutsidePaths = false): TouchedPath[] {
  const isKept = (touched: TouchedPath) => touched.path.length > 0 && touched.path.length <= REPO_PATH_MAX_CHARS && (keepsOutsidePaths || !isOutsidePath(touched.path));
  const sources = [locatedPathsOf, inputPathsOf, commandPathsOfRecord];
  for (const pathsOfSource of sources) {
    const touchedPaths = pathsOfSource(record, workingDirectory).map((touched) => ({ ...touched, path: normalizedPathOf(touched.path) })).filter(isKept);
    if (touchedPaths.length > 0) return touchedPaths;
  }
  return [];
}

function addTouchedPaths(pathSets: PathSets, touchedPaths: readonly TouchedPath[]): void {
  for (const { path, isEdit } of touchedPaths) {
    const isKnownPath = pathSets.readPaths.has(path) || pathSets.editedPaths.has(path);
    if (!isKnownPath && pathSets.readPaths.size + pathSets.editedPaths.size >= MAX_AGENT_TURN_PATHS) continue;
    if (isEdit) {
      pathSets.editedPaths.add(path);
      pathSets.readPaths.delete(path);
      continue;
    }
    if (!pathSets.editedPaths.has(path)) pathSets.readPaths.add(path);
  }
}

function pathSetsOf(agentPaths: AgentPaths | undefined): PathSets {
  return { readPaths: new Set(agentPaths?.readPaths), editedPaths: new Set(agentPaths?.editedPaths) };
}

export function foldPresence(presence: Presence, appendedRecords: readonly TraceRecord[], workingDirectory: string | null, keepsOutsidePaths = false): Presence {
  let { workedPath, turnWorkedPath, namedPaths } = presence;
  let sessionPaths = pathSetsOf(presence);
  let subagentPathsById = new Map(presence.pathsBySubagentId);
  const foldedSubagentPathsById = new Map<string, SubagentPathSets>();
  const sentMessages = [...presence.sentMessages];
  for (const record of appendedRecords) {
    if (record.kind === 'tool_call') {
      const touchedPaths = touchedPathsOf(record, workingDirectory, keepsOutsidePaths);
      addTouchedPaths(sessionPaths, touchedPaths);
      if (record.agentId === undefined) turnWorkedPath = touchedPaths.find((touched) => touched.marksWorkedPath)?.path ?? turnWorkedPath;
      workedPath = turnWorkedPath ?? workedPath;
      if (record.agentId !== undefined && touchedPaths.length > 0) {
        const knownPaths = subagentPathsById.get(record.agentId);
        const subagentPaths = foldedSubagentPathsById.get(record.agentId) ?? { ...pathSetsOf(knownPaths), workedPath: knownPaths?.workedPath ?? null };
        addTouchedPaths(subagentPaths, touchedPaths);
        subagentPaths.workedPath = touchedPaths.find((touched) => touched.marksWorkedPath)?.path ?? subagentPaths.workedPath;
        foldedSubagentPathsById.set(record.agentId, subagentPaths);
      }
    }
    if (record.kind === 'subagent' && record.phase === 'stop') {
      subagentPathsById.delete(record.subagentId);
      foldedSubagentPathsById.delete(record.subagentId);
    }
    if (record.agentId !== undefined) continue;
    if (record.kind === 'agent-message') sentMessages.push({ toSessionId: record.toSessionId, at: record.ts });
    if (record.kind === 'assistant') namedPaths = namedPathsOf(record.text);
    if (record.kind === 'prompt') {
      namedPaths = [];
      turnWorkedPath = null;
      sessionPaths = pathSetsOf(undefined);
      subagentPathsById = new Map();
      foldedSubagentPathsById.clear();
    }
  }
  for (const [subagentId, subagentPaths] of foldedSubagentPathsById) {
    subagentPathsById.set(subagentId, { readPaths: [...subagentPaths.readPaths], editedPaths: [...subagentPaths.editedPaths], workedPath: subagentPaths.workedPath });
  }
  return { workedPath, turnWorkedPath, namedPaths, readPaths: [...sessionPaths.readPaths], editedPaths: [...sessionPaths.editedPaths], pathsBySubagentId: subagentPathsById, sentMessages: sentMessages.slice(-MAX_SENT_MESSAGES) };
}

export function presencePathsOf(presence: Presence): string[] {
  return [...new Set([...(presence.workedPath === null ? [] : [presence.workedPath]), ...presence.namedPaths, ...presence.readPaths, ...presence.editedPaths])];
}

export function shownBoundsOfBoard(board: Board | null, boundsOf: (boxId: string) => Rect | null): (boxId: string) => Rect | null {
  const frameIdByBoxId = collapsedFrameIdByBoxIdOf(board);
  return (boxId) => {
    const frameId = frameIdByBoxId.get(boxId);
    return (frameId === undefined ? null : boundsOf(frameId)) ?? boundsOf(boxId);
  };
}

export function shownIdOfBoard(board: Board | null): (boxId: string) => string {
  const frameIdByBoxId = collapsedFrameIdByBoxIdOf(board);
  return (boxId) => frameIdByBoxId.get(boxId) ?? boxId;
}

export function shownMapBoundsOfBoard(board: Board | null, boundsOf: (boxId: string) => Rect | null): Rect[] {
  if (!board) return [];
  const frameIdByBoxId = collapsedFrameIdByBoxIdOf(board);
  const shownIds = new Set<string>();
  for (const element of board.elements.values()) {
    if (element.kind === 'box') shownIds.add(frameIdByBoxId.get(element.id) ?? element.id);
  }
  return [...shownIds].flatMap((shownId) => boundsOf(shownId) ?? []);
}
