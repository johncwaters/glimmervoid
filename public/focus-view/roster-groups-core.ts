import type { z } from 'zod';
import { SplitBoardPair, SplitShellPair } from '#shared/contracts/browser-config.ts';
import { listedOwnerIdOf } from '../attention-core.ts';

const NO_PATH_KEY = '(no path)';

export interface RosterGroup<Row> {
  key: string;
  label: string;
  title: string;
  projectPath: string | null;
  rows: Row[];
}

interface GroupedRoster<Row> {
  flat: boolean;
  order: string[];
  groups: RosterGroup<Row>[];
}

function basename(p: unknown): string {
  if (!p) return NO_PATH_KEY;
  const s = String(p).replace(/[/\\]+$/, '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  const tail = i === -1 ? s : s.slice(i + 1);
  return tail || NO_PATH_KEY;
}

type GroupPlace = Omit<RosterGroup<unknown>, 'rows'>;

export interface RemotePlace {
  repositoryKey: string | null;
  machineProjectKey: string;
  projectName: string;
}

export interface LinkedGrouping<Row> {
  homeRepositories: readonly { path: string; repositoryKey: string }[];
  remotePlaceOf: (row: Row) => RemotePlace | null;
}

function placeOfPath(projectPath: unknown): GroupPlace {
  const key = projectPath ? String(projectPath) : NO_PATH_KEY;
  if (key === NO_PATH_KEY) return { key, label: NO_PATH_KEY, title: key, projectPath: null };
  return { key, label: basename(key), title: key, projectPath: key };
}

function groupRoster<Row extends { id: string; ownerId?: string | null }>(
  orderedRows: readonly Row[],
  placeOf: (row: Row) => GroupPlace,
  areChildrenWithParent: boolean,
): GroupedRoster<Row> {
  const groupByKey = new Map<string, RosterGroup<Row>>();
  const groupByRowId = new Map<string, RosterGroup<Row>>();
  const parentGroupOf = (row: Row) => (areChildrenWithParent && row.ownerId ? groupByRowId.get(row.ownerId) : undefined);
  const ownGroupOf = (row: Row) => {
    const place = placeOf(row);
    const group = groupByKey.get(place.key) ?? { ...place, rows: [] };
    groupByKey.set(place.key, group);
    return group;
  };
  for (const row of orderedRows) {
    const group = parentGroupOf(row) ?? ownGroupOf(row);
    groupByRowId.set(row.id, group);
    group.rows.push(row);
  }
  return sortedRoster([...groupByKey.values()]);
}

function linkedPlaceOf<Row>(linked: LinkedGrouping<Row>, homePaths: ReadonlySet<string>, projectOf: (row: Row) => unknown): (row: Row) => GroupPlace {
  const homePathByRepositoryKey = new Map<string, string>();
  for (const { path, repositoryKey } of linked.homeRepositories) {
    if (homePaths.has(path) && !homePathByRepositoryKey.has(repositoryKey)) homePathByRepositoryKey.set(repositoryKey, path);
  }
  return (row) => {
    const remotePlace = linked.remotePlaceOf(row);
    if (remotePlace === null) return placeOfPath(projectOf(row));
    const { repositoryKey, machineProjectKey, projectName } = remotePlace;
    const homePath = repositoryKey === null ? undefined : homePathByRepositoryKey.get(repositoryKey);
    if (homePath !== undefined) return placeOfPath(homePath);
    return { key: repositoryKey === null ? machineProjectKey : `repository:${repositoryKey}`, label: projectName, title: projectName, projectPath: null };
  };
}

function sortedRoster<Row>(groups: RosterGroup<Row>[]): GroupedRoster<Row> {
  groups.sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' })
    || a.key.localeCompare(b.key));
  return { flat: groups.length <= 1, order: groups.map((g) => g.key), groups };
}

function withBoardProjects<Row>(roster: GroupedRoster<Row>, boardProjectKeys: Iterable<string>): GroupedRoster<Row> {
  const presentKeys = new Set(roster.order);
  const missingKeys = [...new Set(boardProjectKeys)].filter((key) => !presentKeys.has(key));
  if (missingKeys.length === 0) return roster;
  const boardOnlyGroups = missingKeys.map((key): RosterGroup<Row> => ({
    key,
    label: key === NO_PATH_KEY ? NO_PATH_KEY : basename(key),
    title: key,
    projectPath: key === NO_PATH_KEY ? null : key,
    rows: [],
  }));
  return sortedRoster([...roster.groups, ...boardOnlyGroups]);
}

export function visibleOrder<Row extends { id: string }>(
  groups: GroupedRoster<Row> | null | undefined,
  collapsedSet?: ReadonlySet<string> | null,
  viewedId: string | null = null,
): string[] {
  if (!groups || !Array.isArray(groups.groups)) return [];
  const collapsed = collapsedSet || new Set<string>();
  const ids: string[] = [];

  if (groups.flat) {
    for (const g of groups.groups) for (const row of g.rows) ids.push(row.id);
    return ids;
  }
  const byKey = new Map(groups.groups.map((g) => [g.key, g]));
  for (const key of groups.order) {
    const g = byKey.get(key);
    if (!g) continue;
    const isFolded = collapsed.has(key);
    for (const row of g.rows) {
      if (isFolded && row.id !== viewedId) continue;
      ids.push(row.id);
    }
  }
  return ids;
}

interface RailBoard {
  id: string;
  title: string;
  project: string | null;
  isArchived: boolean;
  connectedSessionIds: readonly string[];
}

export type SplitBoardBySession = Readonly<Record<string, string>>;

const byTitle = (left: RailBoard, right: RailBoard) => left.title.localeCompare(right.title, undefined, { numeric: true, sensitivity: 'base' }) || left.id.localeCompare(right.id);

export function pickNeighborOfRemoved(previousOrder: readonly string[], removedId: string, isShown: (id: string) => boolean, fallbackOrder: readonly string[]): string | null {
  const survivorsAndRemoved = previousOrder.filter((id) => id === removedId || isShown(id));
  if (survivorsAndRemoved.length < 2) return fallbackOrder.find(isShown) ?? null;
  const removedIndex = survivorsAndRemoved.indexOf(removedId);
  const isRemovedLast = removedIndex === survivorsAndRemoved.length - 1;
  return survivorsAndRemoved[isRemovedLast ? removedIndex - 1 : removedIndex + 1] ?? null;
}

export function parseSplitBoardBySession(stored: unknown): SplitBoardBySession {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  return Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''));
}

export function parseSplitShellBySession(stored: unknown): SplitBoardBySession {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  const sessionIdByBoardId = new Map<string, string>();
  for (const [sessionId, boardId] of Object.entries(stored)) {
    if (typeof boardId === 'string' && boardId) sessionIdByBoardId.set(boardId, sessionId);
  }
  return Object.fromEntries([...sessionIdByBoardId].map(([boardId, sessionId]) => [sessionId, boardId]));
}

function pairsOf<Pair>(savedPairs: unknown, pairSchema: z.ZodType<Pair>): Pair[] {
  if (!Array.isArray(savedPairs)) return [];
  return savedPairs.flatMap((pair: unknown) => {
    const parsed = pairSchema.safeParse(pair);
    return parsed.success ? [parsed.data] : [];
  });
}

export function splitsOfSavedBoardPairs(savedPairs: unknown): SplitBoardBySession {
  return parseSplitBoardBySession(Object.fromEntries(pairsOf(savedPairs, SplitBoardPair).map((pair) => [pair.sessionId, pair.boardId])));
}

export function splitsOfSavedShellPairs(savedPairs: unknown): SplitBoardBySession {
  return parseSplitShellBySession(Object.fromEntries(pairsOf(savedPairs, SplitShellPair).map((pair) => [pair.sessionId, pair.shellId])));
}

export function savedBoardPairsOf(splits: SplitBoardBySession): SplitBoardPair[] {
  return Object.entries(splits).map(([sessionId, boardId]) => ({ sessionId, boardId }));
}

export function savedShellPairsOf(splits: SplitBoardBySession): SplitShellPair[] {
  return Object.entries(splits).map(([sessionId, shellId]) => ({ sessionId, shellId }));
}

export function splitsWithoutSession(splits: SplitBoardBySession, removedId: string): SplitBoardBySession {
  const entries = Object.entries(splits);
  const keptEntries = entries.filter(([sessionId, paneId]) => sessionId !== removedId && paneId !== removedId);
  return keptEntries.length === entries.length ? splits : Object.fromEntries(keptEntries);
}

export function splitsOfBoards(splits: SplitBoardBySession, boards: readonly RailBoard[]): SplitBoardBySession {
  const boardIds = new Set(boards.map((board) => board.id));
  const entries = Object.entries(splits);
  const keptEntries = entries.filter(([, boardId]) => boardIds.has(boardId));
  return keptEntries.length === entries.length ? splits : Object.fromEntries(keptEntries);
}

export function openSplit(splits: SplitBoardBySession, sessionId: string, boardId: string): SplitBoardBySession {
  const otherSplits = Object.entries(splits).filter(([splitSessionId, splitBoardId]) => splitSessionId !== sessionId && splitBoardId !== boardId);
  return Object.fromEntries([...otherSplits, [sessionId, boardId]]);
}

export function openBoardSplit(splits: SplitBoardBySession, sessionId: string, boardId: string): SplitBoardBySession {
  if (splits[sessionId] === boardId) return splits;
  return { ...splits, [sessionId]: boardId };
}

export function closeSplit(splits: SplitBoardBySession, sessionId: string): SplitBoardBySession {
  if (!Object.hasOwn(splits, sessionId)) return splits;
  return Object.fromEntries(Object.entries(splits).filter(([splitSessionId]) => splitSessionId !== sessionId));
}

export function liveSplits(splits: SplitBoardBySession, boards: readonly RailBoard[], isLiveSession: (sessionId: string) => boolean): SplitBoardBySession {
  const splitsOfExistingBoards = splitsOfBoards(splits, boards);
  const entries = Object.entries(splitsOfExistingBoards);
  const liveEntries = entries.filter(([sessionId]) => isLiveSession(sessionId));
  return liveEntries.length === entries.length ? splitsOfExistingBoards : Object.fromEntries(liveEntries);
}

export function liveShellSplits(splits: SplitBoardBySession, isLiveSession: (sessionId: string) => boolean): SplitBoardBySession {
  const entries = Object.entries(splits);
  const liveEntries = entries.filter(([sessionId, shellId]) => isLiveSession(sessionId) && isLiveSession(shellId));
  return liveEntries.length === entries.length ? splits : Object.fromEntries(liveEntries);
}

interface ProjectBoards<Board> {
  active: Board[];
  archived: Board[];
}

function projectKeyOf(board: Pick<RailBoard, 'project'>): string {
  return board.project ?? NO_PATH_KEY;
}

function boardsByProject<Board extends RailBoard>(boards: readonly Board[], splits: SplitBoardBySession): Map<string, ProjectBoards<Board>> {
  const splitBoardIds = new Set(Object.values(splits));
  const byProject = new Map<string, ProjectBoards<Board>>();
  for (const board of [...boards].sort(byTitle)) {
    if (splitBoardIds.has(board.id)) continue;
    const key = projectKeyOf(board);
    const projectBoards = byProject.get(key) ?? { active: [], archived: [] };
    (board.isArchived ? projectBoards.archived : projectBoards.active).push(board);
    byProject.set(key, projectBoards);
  }
  return byProject;
}

interface SessionRosterInputs<Row extends { id: string }> {
  rowsInSavedOrder: readonly Row[];
  projectOf: (row: Row) => unknown;
  linked: LinkedGrouping<Row> | null;
  boardSplits: SplitBoardBySession;
  shellSplits: SplitBoardBySession;
}

export function sessionRosterOf<Row extends { id: string; ownerId?: string | null }>(inputs: SessionRosterInputs<Row>, boardProjects: readonly string[] = []) {
  const attachedShellIds = new Set(Object.values(inputs.shellSplits));
  const order = inputs.rowsInSavedOrder.filter((row) => !attachedShellIds.has(row.id));
  const { linked, projectOf } = inputs;
  const homePathsOf = ({ remotePlaceOf }: LinkedGrouping<Row>) => new Set([...boardProjects, ...order.filter((row) => remotePlaceOf(row) === null).map((row) => String(projectOf(row)))]);
  const placeOf = linked === null ? (row: Row) => placeOfPath(projectOf(row)) : linkedPlaceOf(linked, homePathsOf(linked), projectOf);
  const sessionGroups = groupRoster(order, placeOf, linked !== null);
  const groupKeyBySessionId = new Map(sessionGroups.groups.flatMap((group) => group.rows.map((row) => [row.id, group.key] as const)));
  const isOwnedRow = (row: Row) => listedOwnerIdOf(row, groupKeyBySessionId) !== null;
  return { rowsInSavedOrder: inputs.rowsInSavedOrder, order, sessionGroups, groupKeyBySessionId, isOwnedRow, boardSplits: inputs.boardSplits, shellSplits: inputs.shellSplits };
}

export function rosterGroupsOf<Row extends { id: string; ownerId?: string | null }, Board extends RailBoard>({ boards, ...sessionInputs }: SessionRosterInputs<Row> & { boards: readonly Board[] }) {
  const roster = sessionRosterOf(sessionInputs, boards.flatMap(({ project }) => project ?? []));
  const boardsOfProject = boardsByProject(boards, roster.boardSplits);
  return { ...roster, groups: withBoardProjects(roster.sessionGroups, boardsOfProject.keys()), boardsOfProject };
}
