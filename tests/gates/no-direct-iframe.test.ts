import '../helpers/isolate-home.ts';
import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dirname, "../..");
const PUBLIC_DIR = path.join(ROOT, "public");
const OWNER = path.join(PUBLIC_DIR, "SandboxedFrame.tsx");
const SKIP_DIRS = new Set(["node_modules", "dist"]);
const IFRAME_CREATION = /['"`]iframe['"`]|<iframe\b/i;

function collectDashboardSources(dir: string, acc: string[]): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectDashboardSources(full, acc);
      continue;
    }
    if (entry.isFile() && /\.(tsx?|html)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

test("only SandboxedFrame.tsx writes a frame document, because srcdoc inherits a base URL that can carry a frame key", () => {
  const writesDocument = /\.srcdoc\s*=|srcdoc=|setAttribute(?:NS)?\((?:[^,()]*,)?\s*['"`]srcdoc['"`]/i;
  assert.match(fs.readFileSync(OWNER, "utf8"), writesDocument);
  const offenders = collectDashboardSources(PUBLIC_DIR, [])
    .filter((file) => file !== OWNER && writesDocument.test(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(ROOT, file));
  assert.deepEqual(offenders, [], `Write frame documents through writeSandboxedFrameDocument in public/SandboxedFrame.tsx instead:\n  ${offenders.join("\n  ")}`);
});

test("only SandboxedFrame.tsx creates iframes in the dashboard", () => {
  const files = collectDashboardSources(PUBLIC_DIR, []);
  assert.ok(files.includes(OWNER), "public/SandboxedFrame.tsx must exist");
  assert.match(fs.readFileSync(OWNER, "utf8"), IFRAME_CREATION, "the owner no longer matches the iframe pattern, so the gate would pass vacuously");

  const offenders = files
    .filter((file) => file !== OWNER && IFRAME_CREATION.test(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(ROOT, file));

  assert.deepEqual(offenders, [], `Create frames through createSandboxedFrame in public/SandboxedFrame.tsx instead:\n  ${offenders.join("\n  ")}`);
});
