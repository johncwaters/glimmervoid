import { execSync } from 'node:child_process';
import type { ExecSyncOptions } from 'node:child_process';
import fs from 'node:fs';

import pkg from '../package.json' with { type: 'json' };
import { REPO_SLUG } from '../shared/repo.ts';
import { clock } from '../shared/clock.ts';

function run(cmd: string, opts: ExecSyncOptions = {}): void {
  console.log(`  $ ${cmd}`);
  execSync(cmd, { stdio: 'inherit', ...opts });
}

function runCapture(cmd: string): string {
  return execSync(cmd, { encoding: 'utf8' }).trim();
}

function hasCommand(cmd: string): boolean {
  const probe = process.platform === 'win32' ? `where ${cmd}` : `command -v ${cmd}`;
  try {
    execSync(probe, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isAncestor(ancestorRef: string, descendantRef: string): boolean {
  try {
    execSync(`git merge-base --is-ancestor ${ancestorRef} ${descendantRef}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isNpmLoggedIn(): boolean {
  try {
    execSync('npm whoami', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function deprecateVersionsBelowRelease(): void {
  console.log(`\n==> ${TAG} carries a Security section; deprecating the versions below it on npm...`);
  const deprecationMessage = `Security: versions below ${VERSION} have a known vulnerability. Glimmervoid is no longer on npm; install the standalone app from https://github.com/${REPO_SLUG}#quickstart`;
  const deprecateCommand = `npm deprecate "glimmervoid@<${VERSION}" "${deprecationMessage}"`;
  if (!isNpmLoggedIn()) {
    console.log('   npm is not logged in here, so nothing was deprecated. Log in as a package owner and run:');
    console.log(`   ${deprecateCommand}`);
    return;
  }
  try {
    run(deprecateCommand);
  } catch {
    console.log('   npm deprecate failed, so the versions below this release are not marked. Run it again as a package owner:');
    console.log(`   ${deprecateCommand}`);
  }
}

function pauseMs(durationMs: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, durationMs);
}

function findTestRunDispatchedSince(commitSha: string, dispatchedAt: Date): string | null {
  for (let attempt = 0; attempt < TEST_RUN_LOOKUP_ATTEMPTS; attempt++) {
    const listed: { databaseId: number; createdAt: string }[] = JSON.parse(
      runCapture(`gh run list --workflow ${TEST_WORKFLOW} --event workflow_dispatch --commit ${commitSha} --limit 5 --json databaseId,createdAt`),
    );
    const dispatchedRun = listed.find((testRun) => new Date(testRun.createdAt) >= dispatchedAt);
    if (dispatchedRun) return String(dispatchedRun.databaseId);
    pauseMs(TEST_RUN_LOOKUP_INTERVAL_MS);
  }
  return null;
}

function dispatchTestRun(commitSha: string): string | null {
  run(`git push origin ${commitSha}:refs/heads/${TEST_BRANCH}`);
  try {
    const dispatchedAt = new Date(clock.nowMs() - TEST_RUN_CLOCK_SKEW_MS);
    run(`gh workflow run ${TEST_WORKFLOW} --ref ${TEST_BRANCH}`);
    return findTestRunDispatchedSince(commitSha, dispatchedAt);
  } finally {
    deleteTestBranch();
  }
}

function deleteTestBranch(): void {
  try {
    run(`git push origin --delete ${TEST_BRANCH}`);
  } catch {
    console.error(`WARNING: could not delete ${TEST_BRANCH} on origin; delete it by hand.`);
  }
}

function requirePassingTestRun(commitSha: string): void {
  console.log(`\n==> Running ${TEST_WORKFLOW} on ${commitSha} before tagging...`);
  const testRunId = dispatchTestRun(commitSha);
  if (testRunId === null) {
    console.error(`ERROR: no ${TEST_WORKFLOW} run started on ${commitSha}, so nothing was tagged. Run npm run release again.`);
    process.exit(1);
  }
  try {
    run(`gh run watch ${testRunId} --exit-status --interval 10`);
  } catch {
    console.error(`ERROR: ${TEST_WORKFLOW} run ${testRunId} did not pass on ${commitSha}, so nothing was tagged. Fix ${RELEASE_BRANCH} and run npm run release again.`);
    process.exit(1);
  }
}

const testedCommit = runCapture('git rev-parse HEAD');
const VERSION = pkg.version;
const TAG = `v${VERSION}`;
const RELEASE_BRANCH = 'main';
const TEST_BRANCH = `release-test/${TAG}`;
const RELEASE_UPSTREAM = `origin/${RELEASE_BRANCH}`;
const SECURITY_HEADING = /^### Security\b/m;
const TEST_WORKFLOW = 'test.yml';
const TEST_RUN_LOOKUP_ATTEMPTS = 24;
const TEST_RUN_LOOKUP_INTERVAL_MS = 5000;
const TEST_RUN_CLOCK_SKEW_MS = 60_000;

const changelog = fs.readFileSync('CHANGELOG.md', 'utf8');
const versionEscaped = VERSION.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
const releaseSectionPattern = new RegExp(String.raw`^## \[${versionEscaped}\].*\r?\n([\s\S]*?)(?=^## \[|$(?![\r\n]))`, 'm');
const releaseSection = changelog.match(releaseSectionPattern)?.[1].trim() ?? null;

console.log(`==> Releasing glimmervoid ${TAG}\n`);

if (!/^\d+\.\d+\.\d+$/.test(VERSION)) {
  console.error(`ERROR: ${VERSION} is not a release version. Set package.json to X.Y.Z in the release commit first.`);
  process.exit(1);
}

const status = runCapture('git status --porcelain');
if (status) {
  console.error('ERROR: Working tree is dirty. Commit or stash changes first.');
  process.exit(1);
}

run(`git fetch origin ${RELEASE_BRANCH}`);
const isOnMain = isAncestor(testedCommit, RELEASE_UPSTREAM);
if (!isOnMain && !isAncestor(RELEASE_UPSTREAM, testedCommit)) {
  console.error(`ERROR: HEAD has diverged from ${RELEASE_UPSTREAM}. Rebase onto ${RELEASE_UPSTREAM} and re-check before releasing.`);
  process.exit(1);
}

const existingTags = runCapture('git tag -l');
if (existingTags.split('\n').includes(TAG)) {
  console.error(`ERROR: Tag ${TAG} already exists. Bump the version in package.json first.`);
  process.exit(1);
}

if (!hasCommand('gh')) {
  console.error('ERROR: the gh CLI is required: the release waits on a test.yml run before tagging.');
  process.exit(1);
}

console.log('==> Building...');
run('npm run build');
fs.statSync('dist/client/index.html');

console.log('\n==> Checking the tarball contents...');
const NOTICE_LINE = /^npm notice\s+[\d.]+\s*[kMG]?B\s+(.+)$/;
const packedFiles = runCapture('npm pack --dry-run 2>&1')
  .split('\n')
  .map((line) => line.trim().match(NOTICE_LINE))
  .filter((match): match is RegExpMatchArray => match !== null)
  .map((match) => match[1].trim());

if (!packedFiles.includes('dist/bin/glimmervoid.js')) {
  console.error('ERROR: the tarball has no dist/bin/glimmervoid.js, so the installed CLI would have nothing to run.');
  process.exit(1);
}
const rawSources = packedFiles.filter((file) => /\.[cm]?ts$/.test(file) && !file.startsWith('dist/examples/packs/'));
if (rawSources.length > 0) {
  console.error(`ERROR: the tarball ships raw TypeScript sources: ${rawSources.join(', ')}`);
  process.exit(1);
}
console.log(`   ${packedFiles.length} files, all built.`);

if (runCapture('git rev-parse HEAD') !== testedCommit) {
  console.error(`ERROR: the checkout moved off ${testedCommit} while the release checks ran, so nothing was pushed or tagged. Run npm run release again.`);
  process.exit(1);
}
if (!isOnMain) {
  console.log(`\n==> Pushing ${testedCommit} to GitHub...`);
  run(`git push origin ${testedCommit}:refs/heads/${RELEASE_BRANCH}`);
}

requirePassingTestRun(testedCommit);

run(`git fetch origin ${RELEASE_BRANCH}`);
if (!isAncestor(testedCommit, RELEASE_UPSTREAM)) {
  console.error(`ERROR: ${RELEASE_UPSTREAM} no longer contains ${testedCommit}, so nothing was tagged.`);
  process.exit(1);
}

console.log(`\n==> Tagging ${TAG} at ${testedCommit}...`);
run(`git tag -a ${TAG} ${testedCommit} -m "Glimmervoid ${TAG}"`);
run(`git push origin ${TAG}`);

console.log('\n==> Creating GitHub release...');
const notes = releaseSection ?? `Release ${TAG}`;

const tmpFile = 'release-notes.tmp.md';
fs.writeFileSync(tmpFile, notes);
try {
  run(`gh release create ${TAG} --verify-tag --title "Glimmervoid ${TAG}" --notes-file ${tmpFile} --draft`);
  run(`gh workflow run release-tarball.yml --ref ${TAG} -f tag=${TAG}`);
} finally {
  try { fs.unlinkSync(tmpFile); } catch {  }
}

if (releaseSection && SECURITY_HEADING.test(releaseSection)) deprecateVersionsBelowRelease();

console.log(`\n==> Done! Tagged and pushed glimmervoid ${TAG}.`);
console.log('   release-tarball.yml builds the npm tarballs from the tag and attaches them to the draft.');
console.log('   The tag push triggers .github/workflows/release.yml, which attaches the standalone binaries and installers and publishes the draft release. Nothing is published to npm.');
console.log(`   Watch it at https://github.com/${REPO_SLUG}/actions/workflows/release.yml, then confirm with: gh release view ${TAG}`);
