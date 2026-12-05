import type { Git } from "./git.ts";
import { commitsNotLandedSince, readLandedEntries } from "./stamp.ts";

export type Resolution = { commit: string; base: string; files: string[] };

type AuthoredCommit = { commit: string; parents: string[]; authorship: string };

function authoredCommits(git: Git, revisionArgs: string[]): AuthoredCommit[] {
  const listing = git.run(["log", "--no-merges", "--date=raw", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%ad%x1f%s", ...revisionArgs]);
  return listing.stdout.split("\n").filter(Boolean).map((line) => {
    const [commit = "", parentList = "", ...authorship] = line.split("\x1f");
    return { commit, parents: parentList.split(" ").filter(Boolean), authorship: authorship.join("\x1f") };
  });
}

function rewrittenTips(git: Git): string[] {
  const branchRef = git.run(["symbolic-ref", "-q", "HEAD"]).stdout.trim();
  const reflogRef = branchRef === "" ? "HEAD" : branchRef;
  const tips = git.run(["rev-list", "--walk-reflogs", "--ignore-missing", reflogRef]).stdout.split("\n").filter(Boolean);
  return [...new Set(tips)];
}

function landedOriginalsByAuthorship(git: Git, baseRef: string | null, wantedAuthorships: Set<string>): Map<string, AuthoredCommit> {
  const originalsByAuthorship = new Map<string, AuthoredCommit>();
  const tips = rewrittenTips(git);
  if (tips.length === 0) return originalsByAuthorship;
  const excluded = baseRef === null ? ["^HEAD"] : ["^HEAD", `^${baseRef}`];
  const candidates = authoredCommits(git, [...tips, ...excluded]).filter(({ authorship }) => wantedAuthorships.has(authorship));
  if (candidates.length === 0) return originalsByAuthorship;
  const patchIds = git.patchIdsByCommit(["--no-walk", ...candidates.map(({ commit }) => commit)]);
  const landedEntries = readLandedEntries(git);
  for (const candidate of candidates) {
    const isLanded = landedEntries.has(patchIds.get(candidate.commit) ?? "");
    if (isLanded && !originalsByAuthorship.has(candidate.authorship)) originalsByAuthorship.set(candidate.authorship, candidate);
  }
  return originalsByAuthorship;
}

function hasOnlyMarkedConflicts(git: Git, replayedTree: string, conflictLines: string[]): boolean {
  const stageLines = conflictLines.slice(0, conflictLines.indexOf(""));
  const conflictedPaths = [...new Set(stageLines.map((stageLine) => stageLine.slice(stageLine.indexOf("\t") + 1)))];
  if (conflictedPaths.length === 0) return false;
  const marked = git.run(["grep", "-I", "-l", "-z", "--full-name", "-e", "^<<<<<<< ", replayedTree, "--", ...conflictedPaths.map((conflictedPath) => `:(top,literal)${conflictedPath}`)]);
  const markedPaths = new Set(marked.stdout.split("\0").map((entry) => entry.slice(replayedTree.length + 1)));
  return conflictedPaths.every((conflictedPath) => markedPaths.has(conflictedPath));
}

function resolutionOf(git: Git, rewritten: AuthoredCommit, original: AuthoredCommit | undefined): Resolution | null {
  const [newParent] = rewritten.parents;
  const [oldParent] = original?.parents ?? [];
  if (original === undefined || newParent === undefined || oldParent === undefined) return null;
  const replay = git.mergeTree(newParent, original.commit, oldParent);
  const [base = "", ...conflictLines] = replay.stdout.split("\n");
  if (!/^[0-9a-f]{40,64}$/.test(base) || (replay.code !== 0 && !hasOnlyMarkedConflicts(git, base, conflictLines))) return null;
  const difference = git.run(["diff-tree", "-r", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", base, `${rewritten.commit}^{tree}`]);
  if (difference.code !== 0) return null;
  return { commit: rewritten.commit, base, files: difference.stdout.split("\0").filter(Boolean) };
}

export function resolutionsOf(git: Git, baseRef: string | null): { resolutions: Resolution[]; unmatched: string[] } {
  const branchRevisionArgs = [baseRef === null ? "HEAD" : `${baseRef}..HEAD`];
  const withheldCommits = commitsNotLandedSince(git, branchRevisionArgs);
  const authoredById = new Map(authoredCommits(git, branchRevisionArgs).map((authored) => [authored.commit, authored]));
  const wantedAuthorships = new Set(withheldCommits.flatMap((commit) => authoredById.get(commit)?.authorship ?? []));
  const originals = landedOriginalsByAuthorship(git, baseRef, wantedAuthorships);
  const resolutions: Resolution[] = [];
  const unmatched: string[] = [];
  for (const commit of withheldCommits) {
    const rewritten = authoredById.get(commit);
    const resolution = rewritten === undefined ? null : resolutionOf(git, rewritten, originals.get(rewritten.authorship));
    if (resolution === null) unmatched.push(commit);
    if (resolution !== null) resolutions.push(resolution);
  }
  return { resolutions, unmatched };
}
