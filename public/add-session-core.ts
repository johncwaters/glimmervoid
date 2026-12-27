import { SESSION_NAME_PATTERN } from '#shared/contracts/session.ts';
import type { StartPicks } from '#shared/contracts/start-picks.ts';

export type ScannedProject = { name: string; path: string; lastActivityMs?: number };
export type LiveSession = { path: string; isRunning: boolean; isWaiting: boolean };
type LiveCounts = { runningCount: number; waitingCount: number };
export type RecentRow = {
  name: string;
  path: string;
  agentId: string;
  runningCount: number;
  waitingCount: number;
  lastActivityMs: number | null;
  lastStartedAtMs: number | null;
};

const MAX_SESSION_NAME_BASE_LENGTH = 58;
const FALLBACK_SESSION_NAME_BASE = 'session';

function countLiveByPath(live: readonly LiveSession[]): Map<string, LiveCounts> {
  const countsByPath = new Map<string, LiveCounts>();
  for (const session of live) {
    const counts = countsByPath.get(session.path) ?? { runningCount: 0, waitingCount: 0 };
    if (session.isRunning) counts.runningCount += 1;
    if (session.isWaiting) counts.waitingCount += 1;
    countsByPath.set(session.path, counts);
  }
  return countsByPath;
}

function recencyOf(row: RecentRow): number {
  return Math.max(row.lastStartedAtMs ?? 0, row.lastActivityMs ?? 0);
}

export function orderRecentRows(
  projects: readonly ScannedProject[],
  starts: StartPicks['agentByPath'],
  live: readonly LiveSession[],
  pickAgentId: (rememberedAgentId: string | null) => string,
): RecentRow[] {
  const countsByPath = countLiveByPath(live);
  const rows = projects.map((project): RecentRow => {
    const remembered = starts[project.path] ?? null;
    const counts = countsByPath.get(project.path) ?? { runningCount: 0, waitingCount: 0 };
    return {
      name: project.name,
      path: project.path,
      agentId: pickAgentId(remembered?.agentId ?? null),
      runningCount: counts.runningCount,
      waitingCount: counts.waitingCount,
      lastActivityMs: project.lastActivityMs ?? null,
      lastStartedAtMs: remembered?.startedAtMs ?? null,
    };
  });
  return rows.sort((first, second) => recencyOf(second) - recencyOf(first));
}

const EXACT_MATCH_SCORE = 10_000;
const PREFIX_MATCH_SCORE = 8_000;
const BOUNDARY_SUBSTRING_SCORE = 6_000;
const SUBSTRING_MATCH_SCORE = 4_000;
const SUBSEQUENCE_BASE_SCORE = 2_000;
const TYPO_BASE_SCORE = 2_200;
const SHORT_NAME_BONUS = 500;
const WHOLE_SHORT_NAME_TYPO_BONUS = 20;
const TYPO_MIN_TOKEN_LENGTH = 4;
const TYPO_TWO_EDITS_MIN_LENGTH = 8;
const INITIAL_DISTANCE_CAPACITY = 64;

let priorDistanceRow = new Int32Array(INITIAL_DISTANCE_CAPACITY);
let previousDistanceRow = new Int32Array(INITIAL_DISTANCE_CAPACITY);
let currentDistanceRow = new Int32Array(INITIAL_DISTANCE_CAPACITY);

function ensureDistanceCapacity(size: number): void {
  if (currentDistanceRow.length >= size) return;
  let nextCapacity = currentDistanceRow.length;
  while (nextCapacity < size) nextCapacity *= 2;
  priorDistanceRow = new Int32Array(nextCapacity);
  previousDistanceRow = new Int32Array(nextCapacity);
  currentDistanceRow = new Int32Array(nextCapacity);
}

function isWordSeparator(code: number): boolean {
  return code === 47 || code === 45 || code === 95 || code === 46 || code === 32 || code === 92;
}

function scoreSubstringMatch(candidate: string, token: string): number | null {
  const candidateLength = candidate.length;
  const tokenLength = token.length;
  if (candidate === token) return EXACT_MATCH_SCORE;
  if (candidate.startsWith(token)) return PREFIX_MATCH_SCORE - Math.min(400, candidateLength - tokenLength);

  const firstMatchIndex = candidate.indexOf(token);
  if (firstMatchIndex === -1) return null;

  let searchIndex = firstMatchIndex;
  while (searchIndex !== -1) {
    if (searchIndex === 0 || isWordSeparator(candidate.charCodeAt(searchIndex - 1))) {
      return BOUNDARY_SUBSTRING_SCORE - Math.min(300, searchIndex * 4 + (candidateLength - tokenLength));
    }
    searchIndex = candidate.indexOf(token, searchIndex + 1);
  }
  return SUBSTRING_MATCH_SCORE - Math.min(300, firstMatchIndex * 4 + (candidateLength - tokenLength));
}

function scoreSubsequence(candidate: string, token: string): number | null {
  const candidateLength = candidate.length;
  const tokenLength = token.length;
  if (tokenLength === 0 || tokenLength > candidateLength) return null;

  const substringScore = scoreSubstringMatch(candidate, token);
  if (substringScore !== null) return substringScore;

  let tokenIndex = 0;
  let firstMatchIndex = -1;
  let previousMatchIndex = -1;
  let consecutiveCount = 0;
  let matchBonus = 0;
  for (let i = 0; i < candidateLength && tokenIndex < tokenLength; i += 1) {
    if (candidate.charCodeAt(i) !== token.charCodeAt(tokenIndex)) continue;
    if (firstMatchIndex === -1) firstMatchIndex = i;
    const isConsecutive = previousMatchIndex !== -1 && i === previousMatchIndex + 1;
    consecutiveCount = isConsecutive ? consecutiveCount + 1 : 0;
    if (isConsecutive) matchBonus += 24 + consecutiveCount * 6;
    if (i === 0 || isWordSeparator(candidate.charCodeAt(i - 1))) matchBonus += 40;
    previousMatchIndex = i;
    tokenIndex += 1;
  }
  if (tokenIndex < tokenLength) return null;

  const spanLength = previousMatchIndex - firstMatchIndex + 1;
  const gapPenalty = (spanLength - tokenLength) * 18;
  const lengthPenalty = candidateLength - tokenLength;
  return Math.max(
    SUBSEQUENCE_BASE_SCORE - 700,
    SUBSEQUENCE_BASE_SCORE + Math.min(800, matchBonus) - Math.min(700, gapPenalty + lengthPenalty),
  );
}

function isAdjacentTransposition(
  text: string,
  segmentOffset: number,
  token: string,
  tokenIndex: number,
): boolean {
  if (segmentOffset < 1 || tokenIndex < 1) return false;
  return text.charCodeAt(segmentOffset) === token.charCodeAt(tokenIndex - 1)
    && text.charCodeAt(segmentOffset - 1) === token.charCodeAt(tokenIndex);
}

function boundedDamerauDistance(
  text: string,
  segmentStart: number,
  segmentLength: number,
  token: string,
  maximumDistance: number,
): number {
  const tokenLength = token.length;
  const exceedsLimit = maximumDistance + 1;
  if (Math.abs(segmentLength - tokenLength) > maximumDistance) return exceedsLimit;
  ensureDistanceCapacity(tokenLength + 1);
  for (let j = 0; j <= tokenLength; j += 1) {
    previousDistanceRow[j] = j;
    priorDistanceRow[j] = exceedsLimit;
  }
  for (let i = 1; i <= segmentLength; i += 1) {
    const candidateOffset = segmentStart + i - 1;
    const candidateCode = text.charCodeAt(candidateOffset);
    const bandStart = Math.max(1, i - maximumDistance);
    const bandEnd = Math.min(tokenLength, i + maximumDistance);
    currentDistanceRow[0] = i;
    if (bandStart > 1) currentDistanceRow[bandStart - 1] = exceedsLimit;
    if (bandEnd < tokenLength) currentDistanceRow[bandEnd + 1] = exceedsLimit;

    let rowMinimum = exceedsLimit;
    for (let j = bandStart; j <= bandEnd; j += 1) {
      const substitutionCost = previousDistanceRow[j - 1] + (candidateCode === token.charCodeAt(j - 1) ? 0 : 1);
      let bestCost = Math.min(previousDistanceRow[j] + 1, currentDistanceRow[j - 1] + 1, substitutionCost);
      if (i > 1 && isAdjacentTransposition(text, candidateOffset, token, j - 1)) {
        bestCost = Math.min(bestCost, priorDistanceRow[j - 2] + 1);
      }
      currentDistanceRow[j] = bestCost;
      rowMinimum = Math.min(rowMinimum, bestCost);
    }
    if (rowMinimum > maximumDistance) return exceedsLimit;
    const rotatedRow = priorDistanceRow;
    priorDistanceRow = previousDistanceRow;
    previousDistanceRow = currentDistanceRow;
    currentDistanceRow = rotatedRow;
  }
  return previousDistanceRow[tokenLength];
}

interface TypoSegmentInput {
  readonly fullName: string;
  readonly segmentStart: number;
  readonly segmentLength: number;
  readonly shortStart: number;
  readonly token: string;
  readonly maximumDistance: number;
}

function scoreTypoSegment(input: TypoSegmentInput): number {
  const { fullName, segmentStart, segmentLength, shortStart, token, maximumDistance } = input;
  if (segmentLength === 0) return -1;
  const distance = boundedDamerauDistance(fullName, segmentStart, segmentLength, token, maximumDistance);
  if (distance > maximumDistance) return -1;
  const shortBonus = segmentStart >= shortStart ? SHORT_NAME_BONUS : 0;
  return TYPO_BASE_SCORE + shortBonus - distance * 200 - Math.abs(segmentLength - token.length) * 10;
}

function scoreTypoFallback(fullName: string, shortStart: number, token: string): number | null {
  const tokenLength = token.length;
  if (tokenLength < TYPO_MIN_TOKEN_LENGTH) return null;
  const maximumDistance = tokenLength >= TYPO_TWO_EDITS_MIN_LENGTH ? 2 : 1;
  const wholeShortScore = scoreTypoSegment({
    fullName,
    segmentStart: shortStart,
    segmentLength: fullName.length - shortStart,
    shortStart,
    token,
    maximumDistance,
  });
  let bestScore = wholeShortScore >= 0 ? wholeShortScore + WHOLE_SHORT_NAME_TYPO_BONUS : -1;

  let segmentStart = 0;
  const fullLength = fullName.length;
  for (let i = 0; i <= fullLength; i += 1) {
    if (i < fullLength && !isWordSeparator(fullName.charCodeAt(i))) continue;
    const candidateScore = scoreTypoSegment({
      fullName,
      segmentStart,
      segmentLength: i - segmentStart,
      shortStart,
      token,
      maximumDistance,
    });
    if (candidateScore > bestScore) bestScore = candidateScore;
    segmentStart = i + 1;
  }
  return bestScore >= 0 ? bestScore : null;
}

function scoreToken(fullName: string, shortName: string, shortStart: number, token: string): number | null {
  const shortScore = scoreSubsequence(shortName, token);
  if (shortScore !== null && shortScore >= PREFIX_MATCH_SCORE) return shortScore + SHORT_NAME_BONUS;

  let bestScore = shortScore === null ? -1 : shortScore + SHORT_NAME_BONUS;
  if (shortStart > 0) {
    const fullScore = scoreSubsequence(fullName, token);
    if (fullScore !== null && fullScore > bestScore) bestScore = fullScore;
  }
  if (shortScore === null || shortScore < SUBSTRING_MATCH_SCORE) {
    const typoScore = scoreTypoFallback(fullName, shortStart, token);
    if (typoScore !== null && typoScore > bestScore) bestScore = typoScore;
  }
  return bestScore >= 0 ? bestScore : null;
}

function scoreRow(rowName: string, tokens: readonly string[]): number | null {
  const fullName = rowName.toLowerCase();
  const slashIndex = fullName.lastIndexOf('/');
  const shortStart = slashIndex >= 0 ? slashIndex + 1 : 0;
  const shortName = shortStart > 0 ? fullName.slice(shortStart) : fullName;

  let totalScore = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tokenScore = scoreToken(fullName, shortName, shortStart, tokens[i]);
    if (tokenScore === null) return null;
    totalScore += tokenScore;
  }
  return totalScore;
}

export function filterRows<Row extends { name: string }>(rows: readonly Row[], query: string): Row[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...rows];
  const tokens = trimmed.split(/\s+/);
  const matchedIndices: number[] = [];
  const scores = new Float64Array(rows.length);

  for (let i = 0; i < rows.length; i += 1) {
    const rowScore = scoreRow(rows[i].name, tokens);
    if (rowScore === null) continue;
    scores[i] = rowScore;
    matchedIndices.push(i);
  }

  matchedIndices.sort((left, right) => (scores[right] - scores[left]) || (left - right));
  return matchedIndices.map((index) => rows[index]);
}

export function lastPathSegment(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function sessionNameBase(folderName: string): string {
  const allowedCharacters = [...folderName].map((character) => (SESSION_NAME_PATTERN.test(character) ? character : '-'));
  return allowedCharacters.join('').slice(0, MAX_SESSION_NAME_BASE_LENGTH).trim() || FALLBACK_SESSION_NAME_BASE;
}
