import type { TraceRecord } from '#shared/contracts/trace.ts';
import type { Board } from '#shared/contracts/whiteboard.ts';
import type { Rect } from '#shared/whiteboard-layout-core.ts';
import { fileEditsOf } from '#shared/file-edits-core.ts';

export interface Presence {
  workedPath: string | null;
  namedPaths: readonly string[];
  readPaths: readonly string[];
  editedPaths: readonly string[];
}

const MAX_NAMED_PATHS = 20;
const NAMED_PATH = /(?:^|[\s`'"([])((?:[\w.@-]+\/)+[\w.@-]*)/g;
const TRAILING_PUNCTUATION = /[.,:;)]+$/;

export const NO_PRESENCE: Presence = { workedPath: null, namedPaths: [], readPaths: [], editedPaths: [] };

function namedPathsOf(replyText: string): string[] {
  const namedPaths = new Set<string>();
  for (const match of replyText.matchAll(NAMED_PATH)) {
    const namedPath = (match[1] ?? '').replace(TRAILING_PUNCTUATION, '').replace(/^\.\//, '');
    if (namedPath.length === 0 || namedPath.startsWith('/') || namedPath.includes('://')) continue;
    namedPaths.add(namedPath);
    if (namedPaths.size === MAX_NAMED_PATHS) break;
  }
  return [...namedPaths];
}

function isOutsidePath(tracedPath: string): boolean {
  return tracedPath.startsWith('/');
}

function workedPathOf(record: Extract<TraceRecord, { kind: 'tool_call' }>, workingDirectory: string | null, keepsOutsidePaths: boolean): string | null {
  const editedPath = fileEditsOf(record.input, workingDirectory).find((edit) => edit.path.length > 0)?.path ?? null;
  if (editedPath === null || (isOutsidePath(editedPath) && !keepsOutsidePaths)) return null;
  return editedPath;
}

function isPatchInput(input: unknown): boolean {
  return typeof input === 'object' && input !== null && typeof Reflect.get(input, 'changes') === 'object';
}

function addTrailPaths(record: Extract<TraceRecord, { kind: 'tool_call' }>, workingDirectory: string | null, keepsOutsidePaths: boolean, readPaths: Set<string>, editedPaths: Set<string>): void {
  for (const edit of fileEditsOf(record.input, workingDirectory)) {
    if (edit.path.length === 0 || (isOutsidePath(edit.path) && !keepsOutsidePaths)) continue;
    if (edit.hasLineCounts || isPatchInput(record.input)) {
      editedPaths.add(edit.path);
      readPaths.delete(edit.path);
      continue;
    }
    if (!editedPaths.has(edit.path)) readPaths.add(edit.path);
  }
}

export function foldPresence(presence: Presence, appendedRecords: readonly TraceRecord[], workingDirectory: string | null, keepsOutsidePaths = false): Presence {
  let { workedPath, namedPaths } = presence;
  let readPaths = new Set(presence.readPaths);
  let editedPaths = new Set(presence.editedPaths);
  for (const record of appendedRecords) {
    if (record.agentId !== undefined) continue;
    if (record.kind === 'tool_call') {
      workedPath = workedPathOf(record, workingDirectory, keepsOutsidePaths) ?? workedPath;
      addTrailPaths(record, workingDirectory, keepsOutsidePaths, readPaths, editedPaths);
    }
    if (record.kind === 'assistant') namedPaths = namedPathsOf(record.text);
    if (record.kind === 'prompt') {
      namedPaths = [];
      readPaths = new Set();
      editedPaths = new Set();
    }
  }
  return { workedPath, namedPaths, readPaths: [...readPaths], editedPaths: [...editedPaths] };
}

export function presencePathsOf(presence: Presence): string[] {
  return [...new Set([...(presence.workedPath === null ? [] : [presence.workedPath]), ...presence.namedPaths, ...presence.readPaths, ...presence.editedPaths])];
}


export type GlowTier = 'read' | 'named' | 'edited';
export const GLOW_TIER_RANK: Readonly<Record<GlowTier, number>> = { read: 0, named: 1, edited: 2 };

const GLOW_PADDING = 6;
const REPO_MARK_SIZE = 24;
const REPO_MARK_INSET = 8;

interface RepoAgentMark {
  repoKey: string;
  repoName: string;
  anchorBoxId: string;
  agentId: string | null;
}

export interface PresenceMarks {
  glows: readonly { boxId: string; tier: GlowTier }[];
  repoAgents: readonly RepoAgentMark[];
}

export interface ShownGlow {
  tier: GlowTier;
  rect: Rect;
}

export interface ShownRepoAgent {
  mark: RepoAgentMark & { agentId: string };
  rect: Rect;
}

function collapsedFrameIdByBoxIdOf(board: Board | null): Map<string, string> {
  const frameIdByBoxId = new Map<string, string>();
  if (!board) return frameIdByBoxId;
  for (const element of board.elements.values()) {
    if (element.kind !== 'frame' || !element.collapsed) continue;
    for (const boxId of element.contains) frameIdByBoxId.set(boxId, element.id);
  }
  return frameIdByBoxId;
}

export function shownBoundsOfBoard(board: Board | null, boundsOf: (boxId: string) => Rect | null): (boxId: string) => Rect | null {
  const frameIdByBoxId = collapsedFrameIdByBoxIdOf(board);
  return (boxId) => {
    const frameId = frameIdByBoxId.get(boxId);
    return (frameId === undefined ? null : boundsOf(frameId)) ?? boundsOf(boxId);
  };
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

export function shownRepoAgentsOf(marks: readonly RepoAgentMark[], shownBoundsOf: (boxId: string) => Rect | null): ShownRepoAgent[] {
  return marks.flatMap((mark) => {
    const card = shownBoundsOf(mark.anchorBoxId);
    if (card === null || mark.agentId === null) return [];
    return [{ mark: { ...mark, agentId: mark.agentId }, rect: { x: card.x + card.width - REPO_MARK_SIZE - REPO_MARK_INSET, y: card.y - REPO_MARK_SIZE / 2, width: REPO_MARK_SIZE, height: REPO_MARK_SIZE } }];
  });
}

export function shownGlowsOf(glows: PresenceMarks['glows'], shownBoundsOf: (boxId: string) => Rect | null): ShownGlow[] {
  return glows.flatMap(({ boxId, tier }) => {
    const rect = shownBoundsOf(boxId);
    return rect === null ? [] : [{ tier, rect: { x: rect.x - GLOW_PADDING, y: rect.y - GLOW_PADDING, width: rect.width + GLOW_PADDING * 2, height: rect.height + GLOW_PADDING * 2 } }];
  });
}

export function repoAgentsKeyOf(shownRepoAgents: readonly ShownRepoAgent[]): string {
  return shownRepoAgents.map(({ mark, rect }) => `${mark.repoKey} ${mark.agentId} ${mark.repoName} ${rect.x} ${rect.y}`).join('|');
}

export function glowsKeyOf(shownGlows: readonly ShownGlow[]): string {
  return shownGlows.map(({ tier, rect }) => `${tier} ${rect.x} ${rect.y} ${rect.width} ${rect.height}`).join('|');
}
