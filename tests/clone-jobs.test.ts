import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createCloneJobs, removeInterruptedCloneFolders } from '../server/repository-clone.ts';

const FAKE_GIT = `#!/bin/sh
if [ -n "$GLIMMERVOID_TEST_GIT_LOG" ]; then echo "$*" >> "$GLIMMERVOID_TEST_GIT_LOG"; fi
target=""; for a in "$@"; do target="$a"; done
trap 'exit 143' TERM
echo "Cloning into '$target'..." >&2
i=0; while [ $i -lt 6 ]; do printf 'Receiving objects:  %s%% (%s/10)\\r' $((i*10)) $i >&2; sleep 0.1; i=$((i+1)); done
case "$*" in *"--filter=blob:none"*"nofilter"*) echo "fatal: filtering not recognized by server" >&2; exit 128;; esac
case "$target" in *broken*) echo "fatal: repository not found" >&2; exit 128;; esac
mkdir -p "$target/.git"; exit 0
`;

function waitUntil(isReached: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadlineAtMs = performance.now() + 15_000;
    const poll = setInterval(() => {
      if (!isReached() && performance.now() < deadlineAtMs) return;
      clearInterval(poll);
      if (isReached()) resolve();
      if (!isReached()) reject(new Error('the clone jobs never reached the awaited state'));
    }, 20);
  });
}

test('clone jobs run two at a time with progress, a cancel removes the partial folder, and a failure keeps its error', { skip: process.platform === 'win32' }, async () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-clone-jobs-')));
  const cloneRoot = path.join(scratch, 'repos');
  const cacheRoot = path.join(scratch, 'cache');
  const argsLog = path.join(scratch, 'git-args.log');
  const binDir = path.join(scratch, 'bin');
  fs.mkdirSync(path.join(cacheRoot, 'acme', 'one', '.git'), { recursive: true });
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'git'), FAKE_GIT, { mode: 0o755 });
  const pathBefore = process.env.PATH;
  const logBefore = process.env.GLIMMERVOID_TEST_GIT_LOG;
  process.env.PATH = `${binDir}${path.delimiter}${pathBefore}`;
  process.env.GLIMMERVOID_TEST_GIT_LOG = argsLog;
  const logLines: string[] = [];
  const clonedRoots: string[] = [];
  const mostCloningAtOnce = { count: 0 };
  const seenProgress = new Set<string>();
  try {
    const jobs = createCloneJobs({ cloneRootFor: async () => cloneRoot, tokenFor: async () => 'secret-token', onCloned: (root) => clonedRoots.push(root), cacheRoot, log: (line) => logLines.push(line) });
    const stateOf = (name: string) => jobs.list().find((job) => job.name === name)?.state;
    const seenCloningPaths = new Map<string, string>();
    const stopWatching = jobs.onChange(() => {
      mostCloningAtOnce.count = Math.max(mostCloningAtOnce.count, jobs.list().filter((job) => job.state === 'cloning').length);
      for (const job of jobs.list()) {
        seenProgress.add(job.progress);
        if (job.state === 'cloning' && job.path) seenCloningPaths.set(job.name, job.path);
      }
    });
    assert.deepEqual(await jobs.targetPathFor('https://github.com/acme/one'), { ok: true, path: path.join(cloneRoot, 'one') });
    const refusal = jobs.start(['https://github.com/acme/one', 'https://github.com/acme/two', 'https://github.com/acme/broken', 'https://github.com/acme/four', '--upload-pack=x']);
    const waitOneA = jobs.waitFor('https://github.com/acme/one');
    const waitOneB = jobs.waitFor('https://github.com/acme/one.git');
    const waitOneSlug = jobs.waitFor('acme/one');
    const waitBroken = jobs.waitFor('https://github.com/acme/broken');
    const abortController = new AbortController();
    const waitAborted = jobs.waitFor('https://github.com/acme/two', abortController.signal);
    abortController.abort();
    assert.deepEqual(await waitAborted, { ok: false, aborted: true });
    assert.match(String(refusal), /is not a repository URL/);
    assert.deepEqual(jobs.list().map((job) => job.state), ['cloning', 'cloning', 'queued', 'queued']);
    jobs.cancel('https://github.com/acme/four');
    await waitUntil(() => fs.readdirSync(cloneRoot).some((folderName) => folderName.endsWith('-two')) && seenProgress.has('Receiving objects 10%'));
    assert.deepEqual(fs.readdirSync(cloneRoot).filter((folderName) => !folderName.startsWith('.glimmervoid-clone-')), []);
    jobs.cancel('https://github.com/acme/two');
    await waitUntil(() => jobs.list().every((job) => job.state !== 'queued' && job.state !== 'cloning'));
    stopWatching();
    assert.deepEqual(await waitOneA, { ok: true, path: path.join(cloneRoot, 'one') });
    assert.deepEqual(await waitOneB, { ok: true, path: path.join(cloneRoot, 'one') });
    assert.deepEqual(await waitOneSlug, { ok: true, path: path.join(cloneRoot, 'one') });
    assert.equal(seenCloningPaths.get('acme/one'), path.join(cloneRoot, 'one'));
    const brokenOutcome = await waitBroken;
    assert.equal(brokenOutcome.ok, false);
    assert.match('error' in brokenOutcome ? brokenOutcome.error : '', /repository not found/);
    assert.equal(jobs.list().find((job) => job.name === 'acme/broken')?.path, undefined);
    assert.deepEqual([stateOf('acme/one'), stateOf('acme/two'), stateOf('acme/broken'), stateOf('acme/four')], ['done', 'cancelled', 'failed', 'cancelled']);
    assert.equal(mostCloningAtOnce.count, 2);
    assert.deepEqual(fs.readdirSync(cloneRoot), ['one']);
    assert.match(jobs.list().find((job) => job.name === 'acme/broken')?.error ?? '', /repository not found/);
    assert.deepEqual(clonedRoots, [cloneRoot]);
    assert.deepEqual(logLines.map((line) => line.replace(/ in \d+ s$/, '')).sort(), ['[clone] cancelled acme/four', '[clone] cancelled acme/two', '[clone] failed acme/broken: git clone https://github.com/acme/broken failed: fatal: repository not found', '[clone] finished acme/one', '[clone] started acme/broken', '[clone] started acme/one', '[clone] started acme/two']);
    assert.equal(JSON.stringify([logLines, jobs.list()]).includes('secret-token'), false);
    fs.rmSync(path.join(cloneRoot, 'one'), { recursive: true });
    assert.deepEqual(await jobs.waitFor('https://github.com/acme/one'), { ok: true, path: path.join(cloneRoot, 'one') });
    assert.equal(fs.existsSync(path.join(cloneRoot, 'one', '.git')), true);
    fs.rmSync(path.join(cloneRoot, 'one'), { recursive: true });
    await jobs.forgetMissingFolders();
    assert.equal(stateOf('acme/one'), undefined);
    jobs.start(['https://github.com/acme/nofilter']);
    await waitUntil(() => stateOf('acme/nofilter') === 'done');
    jobs.start(['https://github.com/acme/fullrepo'], { isFullHistory: true });
    await waitUntil(() => stateOf('acme/fullrepo') === 'done');
    const invocations = fs.readFileSync(argsLog, 'utf8').trim().split('\n');
    const oneCall = invocations.find((line) => line.includes('acme/one')) ?? '';
    assert.match(oneCall, /--filter=blob:none/);
    assert.equal(oneCall.includes(`--reference-if-able ${path.join(cacheRoot, 'acme', 'one')} --dissociate`), true);
    const nofilterCalls = invocations.filter((line) => line.includes('acme/nofilter'));
    assert.equal(nofilterCalls.length, 2);
    assert.match(nofilterCalls[0] ?? '', /--filter=blob:none/);
    assert.equal((nofilterCalls[1] ?? '').includes('--filter='), false);
    const fullCall = invocations.find((line) => line.includes('acme/fullrepo')) ?? '';
    assert.equal(fullCall.includes('--filter='), false);
    assert.equal(fullCall.includes('--reference-if-able'), false);
  } finally {
    process.env.PATH = pathBefore;
    if (logBefore === undefined) delete process.env.GLIMMERVOID_TEST_GIT_LOG;
    if (logBefore !== undefined) process.env.GLIMMERVOID_TEST_GIT_LOG = logBefore;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('a start removes the working folder of a clone no running server owns and nothing else', async () => {
  const cloneRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-clone-restart-')));
  const neverRunningPid = 2_147_483_646;
  const leftByStoppedServer = `.glimmervoid-clone-${neverRunningPid}-0a1b2c3d-widget`;
  const leftByThisPidEarlier = `.glimmervoid-clone-${process.pid}-0a1b2c3d-gadget`;
  const ownedByRunningServer = `.glimmervoid-clone-${process.ppid}-0a1b2c3d-live`;
  const keptFolders = [ownedByRunningServer, '.glimmervoid-clone-notes', 'widget'];
  const logLines: string[] = [];
  try {
    for (const folderName of [leftByStoppedServer, leftByThisPidEarlier, ...keptFolders]) fs.mkdirSync(path.join(cloneRoot, folderName, '.git'), { recursive: true });
    await removeInterruptedCloneFolders([cloneRoot, path.join(cloneRoot, 'absent')], { log: (line) => logLines.push(line) });
    assert.deepEqual(fs.readdirSync(cloneRoot).sort(), [...keptFolders].sort());
    assert.equal(logLines.length, 2);
  } finally {
    fs.rmSync(cloneRoot, { recursive: true, force: true });
  }
});
