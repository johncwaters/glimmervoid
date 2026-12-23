import '../helpers/isolate-home.ts';
import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dirname, "../..");
const PUBLIC_DIR = path.join(ROOT, "public");
const OWNER = path.join(PUBLIC_DIR, "server-url.ts");
const ROOT_SCOPED_WORKER = path.join(PUBLIC_DIR, "service-worker.ts");
const EXEMPT_FILES = new Set([OWNER, ROOT_SCOPED_WORKER]);
const SKIP_DIRS = new Set(["node_modules", "dist"]);

const ROOT_ABSOLUTE_LITERAL = /(?<!websiteUrl\(|\))["'`]\/(?:[a-zA-Z]|\$\{[^}]*\}\/)/;
const ROOT_ABSOLUTE_CSS_URL = /url\(\s*["']?\/[a-zA-Z]/;
const URL_BUILT_FROM_HOST = /\$\{(?:window\.)?location\.(?:origin|host)\}\/|location\.(?:origin|host)\s*\+|new URL\([^)]*,\s*(?:window\.)?location\.origin/;
const SHARED_SERVER_PATH = /(?:\b[A-Z][A-Z_]*_ROUTE\b|\bTRANSFER_PATH\b|\bboardMediaNamedPath\()/g;
const RESOLVED_BEFORE = /(?:serverUrl|serverSocketUrl|serverSocketUrl\(withPageToken|askForStatus|postToSpeech)\((?:`\$\{)?$/;

const URL_SINK = /(?:\bfetch\(|\bnew WebSocket\(|\.src = |<(?:img|video|audio|iframe|source)\b[^>]*?\ssrc=\{|^\s*src=\{)(?<url>[^,;{}]+)/g;
const RESOLVED_URL = /^(?:serverUrl|serverSocketUrl|mediaOriginalUrlOf|mediaDrawnUrlOf|mediaNamedUrlOf)\(/;
const SINKS_FED_A_RESOLVED_OR_LOCAL_URL = new Set([
  "public/SandboxedFrame.tsx documentUrlWithoutFrameKeyBase(html)",
  "public/control-ws.ts url)",
  "public/alert-sound.ts soundUrl",
  "public/boot/view-registry.ts entryChunkUrl",
  "public/doc-editor/markup-pane.ts image.src",
  "public/doc-editor/markup-pane.ts objectUrl",
  "public/focus-view/PictureFrame.tsx transferredUrl() ?? drawnUrl()",
  "public/gestures/gesture-worker.ts handModelUrl",
  "public/interface-sound/interface-sound.ts takeUrl",
  "public/session-card/terminal-link-popup.ts iconDataUrl",
  "public/whiteboard/board-gl-renderer.ts href",
  "public/whiteboard/deck-frame.ts deckHref)",
  "public/whiteboard/view/BoardMediaViewer.tsx src",
]);

function collectDashboardSources(dir: string, acc: string[]): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectDashboardSources(full, acc);
      continue;
    }
    if (entry.isFile() && /\.(tsx?|html|css)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

function withoutImports(source: string): string {
  return source.replace(/^import\b[^;]*;/gm, (statement) => statement.replace(/[^\n]/g, " "));
}

function hasUnresolvedSharedPath(line: string): boolean {
  return [...line.matchAll(SHARED_SERVER_PATH)].some((match) => !RESOLVED_BEFORE.test(line.slice(0, match.index)));
}

function hasUnresolvedSink(line: string, relativePath: string): boolean {
  return [...line.matchAll(URL_SINK)].some((match) => {
    const url = (match.groups?.url ?? "").trim();
    return !RESOLVED_URL.test(url) && !SINKS_FED_A_RESOLVED_OR_LOCAL_URL.has(`${relativePath} ${url}`);
  });
}

function isRootAbsolute(line: string): boolean {
  return ROOT_ABSOLUTE_LITERAL.test(line) || ROOT_ABSOLUTE_CSS_URL.test(line) || URL_BUILT_FROM_HOST.test(line) || hasUnresolvedSharedPath(line);
}

test("every URL the dashboard sends to its server resolves through server-url.ts", () => {
  const files = collectDashboardSources(PUBLIC_DIR, []);
  assert.ok(files.includes(OWNER), "public/server-url.ts must exist");
  for (const rootAbsolute of ["fetch('/control-token')", ["`/$", "{route}/latest`"].join(""), 'href="/favicon.svg"', "url(/fonts/mono.woff2)", ["`$", "{location.origin}/control`"].join(""), "fetch(WHITEBOARD_ASSET_ROUTE)", "new WebSocket(TRANSFER_PATH)"]) {
    assert.ok(isRootAbsolute(rootAbsolute), `the gate no longer catches ${rootAbsolute}`);
  }

  for (const unresolvedSink of ["frame.src = source.url;", "<img class=\"icon\" src={row().iconUrl ?? ''} alt=\"\" />", "fetch('/' + name)", "new WebSocket(attachPath)"]) {
    assert.ok(hasUnresolvedSink(unresolvedSink, "public/planted.ts"), `the gate no longer catches ${unresolvedSink}`);
  }

  const offenders = files
    .filter((file) => !EXEMPT_FILES.has(file))
    .flatMap((file) => withoutImports(fs.readFileSync(file, "utf8")).split("\n")
      .flatMap((line, index) => (isRootAbsolute(line) || hasUnresolvedSink(line, path.relative(ROOT, file)) ? [`${path.relative(ROOT, file)}:${index + 1}: ${line.trim()}`] : [])));

  assert.deepEqual(offenders, [], `The dashboard also runs under a path prefix. Pass a path without a leading slash through serverUrl or serverSocketUrl in public/server-url.ts instead:\n  ${offenders.join("\n  ")}`);
});
