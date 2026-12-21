import '../helpers/isolate-home.ts';
import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dirname, "../..");

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "coverage",
  "public",
  "tests",
  "harness",
  "scripts",
  "examples",
  ".git",
  ".omc",
  ".glimmervoid",
  ".claude",
  ".glimmervoid-worktrees",
]);

const OPEN_WATCH_CALL = /(?<!function )\bopenWatch\(/g;
const NATIVE_WATCH = /\b(?:(?:fs\w*|promises)\.watch|watchFn|openNativeWatch)\(|import\s[^;]*\{[^}]*\bwatch\b[^}]*\}\s*from\s*['"](?:node:)?fs(?:\/promises)?['"]/g;
const CANONICALIZED_ARG = /^canonicalizePath\(/;

const ALLOWED = new Map([
  [path.join(ROOT, "server", "path-watch.ts"), ["realFolder", "realFile"]],
]);

const NATIVE_WATCH_FILES = new Set(["watch-client.ts", "watch-worker.ts"].map((fileName) => path.join(ROOT, "server", fileName)));

function collectJsFiles(dir: string, acc: string[]): string[] {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(full, acc);
      continue;
    }
    if (entry.isFile() && /\.(js|mjs|cjs|ts|mts|cts)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

function lineNumberAt(src: string, index: number): number {
  return src.slice(0, index).split("\n").length;
}

test("every watched path is canonicalized first (Windows 8.3 short paths abort libuv)", () => {
  const files = collectJsFiles(ROOT, []);
  assert.ok(files.length > 20, `expected to scan the runtime tree, only found ${files.length} files`);

  const offenders: string[] = [];
  let watchCallsSeen = 0;
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const allowedArgs = ALLOWED.get(file) ?? [];
    for (const match of src.matchAll(OPEN_WATCH_CALL)) {
      watchCallsSeen += 1;
      const argument = src.slice(match.index + match[0].length);
      if (CANONICALIZED_ARG.test(argument)) continue;
      if (allowedArgs.some((allowedArg) => argument.startsWith(`${allowedArg},`))) continue;
      offenders.push(`${path.relative(ROOT, file)}:${lineNumberAt(src, match.index)}`);
    }
  }

  assert.ok(watchCallsSeen >= 3, `expected to find the three openWatch sites in server/path-watch.ts, found ${watchCallsSeen}`);

  assert.deepEqual(
    offenders,
    [],
    `These openWatch targets must be wrapped in canonicalizePath (shared/canonical-paths.ts):\n  ${offenders.join("\n  ")}`,
  );
});

test("every file watcher opens through openWatch (closing one on the main thread can freeze a Mac)", () => {
  const offenders = collectJsFiles(ROOT, [])
    .filter((file) => !NATIVE_WATCH_FILES.has(file))
    .flatMap((file) => {
      const src = fs.readFileSync(file, "utf8");
      return [...src.matchAll(NATIVE_WATCH)].map((match) => `${path.relative(ROOT, file)}:${lineNumberAt(src, match.index)}`);
    });

  assert.deepEqual(offenders, [], `Open these watchers with openWatch from server/watch-client.ts:\n  ${offenders.join("\n  ")}`);
});
