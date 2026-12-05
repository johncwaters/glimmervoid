import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Git } from "./git.ts";

export type TreeMove =
  | { outcome: "moved"; warning: string | null }
  | { outcome: "ignoredFilesInTheWay"; files: string[] }
  | { outcome: "failed"; failureText: string };

export type IgnoredListing = { files: string[] } | { failureText: string };

type WrittenEntry = { bytePath: string; mode: string; oid: string };
type GitBytesResult = { code: number; stdout: Buffer; stderr: string };

const ABSENT_MODE = "000000";
const SUBMODULE_MODE = "160000";
const SYMLINK_MODE = "120000";
const NO_EXIT_CODE = -1;
const TOP_LEVEL_PATHSPEC_PREFIX = ":/:";
const GIT_OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;
const INHERITED_PATHSPEC_SETTINGS = ["GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS", "GIT_LITERAL_PATHSPECS"];
const CARRIED_EDITS_WARNING = "uncommitted changes outside the stamped paths were carried onto the promoted branch and left unstaged";

export function listIgnoredFilesInTheWay(git: Git, worktreeOrSubdirectory: string, target: string): IgnoredListing {
  try {
    return listIgnoredFilesInTheWayOrThrow(git, worktreeOrSubdirectory, target);
  } catch (error) {
    return { failureText: error instanceof Error ? error.message : String(error) };
  }
}

function listIgnoredFilesInTheWayOrThrow(git: Git, worktreeOrSubdirectory: string, target: string): IgnoredListing {
  const topLevel = git.run(["rev-parse", "--show-toplevel"], { cwd: worktreeOrSubdirectory });
  if (topLevel.code !== 0) {
    return { failureText: gitFailureText("rev-parse --show-toplevel", topLevel.stderr, topLevel.stdout) };
  }
  const worktree = topLevel.stdout.trim();
  const diff = runGitBytes(worktree, ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", "HEAD", target, "--"]);
  if (diff.code !== 0) {
    return { failureText: gitFailureText("diff", diff.stderr, "") };
  }
  const { writtenEntries, gitlinksAtHead } = parseRawDiff(diff.stdout.toString("latin1"));
  const pathsInTheWay = new Set<string>();
  const pathsHeldBySubmodule = new Set<string>();
  const filesToCompare = new Map<string, WrittenEntry>();
  const isBlockingParentByPath = new Map<string, boolean>();
  function isBlockingParent(parent: string): boolean {
    const known = isBlockingParentByPath.get(parent);
    if (known !== undefined) {
      return known;
    }
    const parentStats = lstatOrNull(onDisk(worktree, parent));
    const isBlocking = parentStats !== null && !parentStats.isDirectory();
    isBlockingParentByPath.set(parent, isBlocking);
    return isBlocking;
  }
  for (const entry of writtenEntries) {
    const parents = parentDirectories(entry.bytePath);
    const collected = parents.some((parent) => gitlinksAtHead.has(parent)) ? pathsHeldBySubmodule : pathsInTheWay;
    const blockingParent = parents.find(isBlockingParent);
    if (blockingParent !== undefined) {
      collected.add(blockingParent);
      continue;
    }
    const stats = lstatOrNull(onDisk(worktree, entry.bytePath));
    const isGitlink = entry.mode === SUBMODULE_MODE;
    if (stats === null || (isGitlink && stats.isDirectory())) {
      continue;
    }
    if (stats.isDirectory()) {
      collectEntriesUnder(worktree, entry.bytePath, gitlinksAtHead, gitlinksAtHead.has(entry.bytePath) ? pathsHeldBySubmodule : collected, pathsHeldBySubmodule);
      continue;
    }
    if (!isGitlink) {
      filesToCompare.set(entry.bytePath, entry);
    }
    collected.add(entry.bytePath);
  }
  const ignoredPaths = ignoredAmong(worktree, [...pathsInTheWay]);
  if ("failureText" in ignoredPaths) {
    return ignoredPaths;
  }
  const pathsAtRisk = [...new Set([...ignoredPaths, ...pathsHeldBySubmodule])];
  const unchangedFiles = filesHoldingTargetContent(worktree, pathsAtRisk.filter((pathAtRisk) => filesToCompare.has(pathAtRisk)), filesToCompare);
  if ("failureText" in unchangedFiles) {
    return unchangedFiles;
  }
  return {
    files: pathsAtRisk.filter((pathAtRisk) => !unchangedFiles.has(pathAtRisk)).map((pathAtRisk) => displayedPath(onDisk(worktree, pathAtRisk))),
  };
}

export function fastForwardCheckedOutTree(git: Git, worktree: string, target: string): TreeMove {
  const refusal = refusalBeforeMove(git, worktree, target);
  if (refusal !== null) {
    return refusal;
  }
  const merge = git.run(["merge", "--ff-only", target], { cwd: worktree });
  if (merge.code !== 0) {
    return { outcome: "failed", failureText: (merge.stderr || merge.stdout).trim() };
  }
  return { outcome: "moved", warning: null };
}

export function resetCheckedOutTree(git: Git, worktree: string, target: string): TreeMove {
  const refusal = refusalBeforeMove(git, worktree, target);
  if (refusal !== null) {
    return refusal;
  }
  const reset = git.run(["reset", "-q", "--keep", target], { cwd: worktree });
  if (reset.code !== 0) {
    return { outcome: "failed", failureText: (reset.stderr || reset.stdout).trim() };
  }
  return { outcome: "moved", warning: null };
}

export function moveCurrentTreeCarryingEdits(git: Git, target: string, featureTip: string): TreeMove {
  const refusal = refusalBeforeMove(git, git.repo, target);
  if (refusal !== null) {
    return refusal;
  }
  const reset = git.run(["reset", "--keep", target]);
  if (reset.code === 0) {
    return { outcome: "moved", warning: null };
  }
  const carryWarning = carryUncommittedOnto(git, target, featureTip);
  if (carryWarning === null) {
    return { outcome: "failed", failureText: (reset.stderr || reset.stdout || "unknown error").trim() };
  }
  return { outcome: "moved", warning: carryWarning };
}

function refusalBeforeMove(git: Git, worktree: string, target: string): TreeMove | null {
  const listing = listIgnoredFilesInTheWay(git, worktree, target);
  if ("failureText" in listing) {
    return { outcome: "failed", failureText: `could not list the ignored files a move of ${worktree} to ${target} would overwrite: ${listing.failureText}` };
  }
  if (listing.files.length > 0) {
    return { outcome: "ignoredFilesInTheWay", files: listing.files };
  }
  return null;
}

function carryUncommittedOnto(git: Git, rebasedTip: string, featureTip: string): string | null {
  const scratchDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "commit-skill-snapshot-"));
  try {
    return carryUncommittedWith(git, rebasedTip, featureTip, path.join(scratchDirectory, "index"));
  } finally {
    fs.rmSync(scratchDirectory, { recursive: true, force: true });
  }
}

function carryUncommittedWith(git: Git, rebasedTip: string, featureTip: string, scratchIndexPath: string): string | null {
  const uncommittedTree = git.workingTreeOid(scratchIndexPath);
  if (uncommittedTree === null) {
    return null;
  }
  const snapshot = git.commitTree(uncommittedTree, featureTip, "land.ts uncommitted snapshot");
  if (snapshot === null) {
    return null;
  }
  const rebasedTree = git.treeOid(rebasedTip);
  const rebasedOverFeature = rebasedTree === null ? null : git.commitTree(rebasedTree, featureTip, "land.ts rebased tree over the feature tip");
  if (rebasedOverFeature === null) {
    return null;
  }
  const merged = git.mergeTree(rebasedOverFeature, snapshot);
  if (merged.code !== 0) {
    return null;
  }
  const mergedTree = (merged.stdout.split("\n")[0] ?? "").trim();
  const mainlineChangedPaths = git.changedPathsBetween(uncommittedTree, mergedTree);
  if (mainlineChangedPaths === null) {
    return null;
  }
  if (git.workingTreeOid(scratchIndexPath) !== uncommittedTree) {
    return null;
  }
  if (git.run(["reset", "--mixed", "-q", rebasedTip]).code !== 0) {
    return null;
  }
  if (mainlineChangedPaths.length === 0) {
    return CARRIED_EDITS_WARNING;
  }
  const restore = git.run(["restore", `--source=${mergedTree}`, "--worktree", "--no-overlay", "--pathspec-from-file=-", "--pathspec-file-nul"], {
    input: mainlineChangedPaths.map((changedPath) => `${changedPath}\0`).join(""),
  });
  if (restore.code !== 0) {
    return `the branch moved to ${rebasedTip} but mainline's changes to uncommitted files were not written; the uncommitted snapshot is ${snapshot}`;
  }
  return CARRIED_EDITS_WARNING;
}

function runGitBytes(cwd: string, args: string[], input?: Buffer): GitBytesResult {
  const env = { ...process.env };
  for (const settingName of INHERITED_PATHSPEC_SETTINGS) {
    delete env[settingName];
  }
  const proc = spawnSync("git", args, { cwd, input, env, maxBuffer: GIT_OUTPUT_LIMIT_BYTES });
  if (proc.error !== undefined || proc.status === null) {
    return { code: NO_EXIT_CODE, stdout: Buffer.alloc(0), stderr: proc.error?.message ?? `git ${args[0]} was stopped by ${proc.signal ?? "an unknown cause"}` };
  }
  return { code: proc.status, stdout: proc.stdout, stderr: proc.stderr.toString("utf8") };
}

function gitFailureText(command: string, stderr: string, stdout: string): string {
  return `git ${command} failed: ${(stderr || stdout).trim() || "no output"}`;
}

function onDisk(worktree: string, bytePath: string): Buffer {
  return Buffer.concat([Buffer.from(`${worktree}/`, "utf8"), Buffer.from(bytePath, "latin1")]);
}

function displayedPath(absolutePath: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(absolutePath);
  } catch {
    return gitQuoted(absolutePath);
  }
}

function gitQuoted(bytes: Buffer): string {
  const escaped = [...bytes].map((byte) => {
    if (byte === 0x22 || byte === 0x5c) {
      return `\\${String.fromCharCode(byte)}`;
    }
    if (byte < 0x20 || byte > 0x7e) {
      return `\\${byte.toString(8).padStart(3, "0")}`;
    }
    return String.fromCharCode(byte);
  });
  return `"${escaped.join("")}"`;
}

function parseRawDiff(rawDiff: string): { writtenEntries: WrittenEntry[]; gitlinksAtHead: Set<string> } {
  const fields = rawDiff.split("\0");
  const writtenEntries: WrittenEntry[] = [];
  const gitlinksAtHead = new Set<string>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [sourceModeField = "", destinationMode = ABSENT_MODE, , destinationOid = ""] = (fields[index] ?? "").split(" ");
    const bytePath = fields[index + 1] ?? "";
    if (bytePath === "") {
      continue;
    }
    if (sourceModeField === `:${SUBMODULE_MODE}`) {
      gitlinksAtHead.add(bytePath);
    }
    if (destinationMode !== ABSENT_MODE) {
      writtenEntries.push({ bytePath, mode: destinationMode, oid: destinationOid });
    }
  }
  return { writtenEntries, gitlinksAtHead };
}

function parentDirectories(bytePath: string): string[] {
  const segments = bytePath.split("/");
  return segments.slice(0, -1).map((_, depth) => segments.slice(0, depth + 1).join("/"));
}

function collectEntriesUnder(
  worktree: string,
  directoryBytePath: string,
  gitlinksAtHead: Set<string>,
  collected: Set<string>,
  collectedHeldBySubmodule: Set<string>,
): void {
  for (const dirent of fs.readdirSync(onDisk(worktree, directoryBytePath), { withFileTypes: true, encoding: "buffer" })) {
    const childBytePath = `${directoryBytePath}/${dirent.name.toString("latin1")}`;
    if (dirent.isDirectory()) {
      const childCollected = gitlinksAtHead.has(childBytePath) ? collectedHeldBySubmodule : collected;
      collectEntriesUnder(worktree, childBytePath, gitlinksAtHead, childCollected, collectedHeldBySubmodule);
      continue;
    }
    collected.add(childBytePath);
  }
}

function lstatOrNull(absolutePath: Buffer): fs.Stats | null {
  try {
    return fs.lstatSync(absolutePath);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw error;
  }
}

function ignoredAmong(worktree: string, bytePaths: string[]): string[] | { failureText: string } {
  if (bytePaths.length === 0) {
    return [];
  }
  const stdinPaths = bytePaths.map((bytePath) => `${TOP_LEVEL_PATHSPEC_PREFIX}${bytePath}\0`).join("");
  const check = runGitBytes(worktree, ["check-ignore", "-z", "--stdin"], Buffer.from(stdinPaths, "latin1"));
  if (check.code !== 0 && check.code !== 1) {
    return { failureText: gitFailureText("check-ignore", check.stderr, "") };
  }
  const reportedPaths = check.stdout.toString("latin1").split("\0").filter(Boolean);
  return [...new Set(reportedPaths.map((reportedPath) => reportedPath.slice(reportedPath.startsWith(TOP_LEVEL_PATHSPEC_PREFIX) ? TOP_LEVEL_PATHSPEC_PREFIX.length : 0)))];
}

function filesHoldingTargetContent(
  worktree: string,
  bytePaths: string[],
  writtenEntryByPath: Map<string, WrittenEntry>,
): Set<string> | { failureText: string } {
  const unchangedFiles = new Set<string>();
  const regularFiles: string[] = [];
  for (const bytePath of bytePaths) {
    const entry = writtenEntryByPath.get(bytePath);
    const stats = lstatOrNull(onDisk(worktree, bytePath));
    if (entry === undefined || stats === null) {
      continue;
    }
    const isTargetSymlink = entry.mode === SYMLINK_MODE;
    if (stats.isSymbolicLink() !== isTargetSymlink) {
      continue;
    }
    if (isTargetSymlink) {
      const blob = runGitBytes(worktree, ["cat-file", "blob", entry.oid]);
      if (blob.code === 0 && blob.stdout.equals(fs.readlinkSync(onDisk(worktree, bytePath), { encoding: "buffer" }))) {
        unchangedFiles.add(bytePath);
      }
      continue;
    }
    if (stats.isFile() && !bytePath.includes("\n") && !bytePath.startsWith('"') && !bytePath.endsWith("\r")) {
      regularFiles.push(bytePath);
    }
  }
  if (regularFiles.length === 0) {
    return unchangedFiles;
  }
  const hashes = runGitBytes(worktree, ["hash-object", "--stdin-paths"], Buffer.from(regularFiles.map((bytePath) => `${bytePath}\n`).join(""), "latin1"));
  if (hashes.code !== 0) {
    return { failureText: gitFailureText("hash-object --stdin-paths", hashes.stderr, "") };
  }
  const diskOids = hashes.stdout.toString("latin1").split("\n");
  regularFiles.forEach((bytePath, index) => {
    if (diskOids[index] === writtenEntryByPath.get(bytePath)?.oid) {
      unchangedFiles.add(bytePath);
    }
  });
  return unchangedFiles;
}
