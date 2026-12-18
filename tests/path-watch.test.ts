import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { execFileAsync } from '../server/child-process-safe.ts';
import { watchPath, watchTree } from '../server/path-watch.ts';
import { waitFor, waitForFsWatchToArm } from './helpers/wait-for.ts';

const HELD_FSEVENTS_SOURCE = path.join(import.meta.dirname, 'fixtures', 'held-fsevents.c');
const PATH_WATCH_URL = pathToFileURL(path.join(import.meta.dirname, '..', 'server', 'path-watch.ts')).href;
const STALL_PROBE = `
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
const [root, pathWatchUrl, trigger] = process.argv.slice(2);
const { watchPath } = await import(pathWatchUrl);
const followedFileIn = (folder) => {
  fs.mkdirSync(path.join(root, folder));
  const filePath = path.join(root, folder, 'followed.txt');
  fs.writeFileSync(filePath, 'before');
  return filePath;
};
const keptFile = followedFileIn('kept');
let changeCount = 0;
watchPath(keptFile, () => { changeCount += 1; }, { debounceMs: 20 });
const stopFollowing = watchPath(followedFileIn('removed'), () => {}, { debounceMs: 20 });
const addedFile = followedFileIn('added');
const stallBy = { close: stopFollowing, open: () => watchPath(addedFile, () => {}, { debounceMs: 20 }) };
await sleep(1000);
changeCount = 0;
let longestPauseMs = 0;
let lastTickAt = performance.now();
setInterval(() => {
  longestPauseMs = Math.max(longestPauseMs, performance.now() - lastTickAt);
  lastTickAt = performance.now();
}, 10);
fs.writeFileSync(process.env.HOLD_FILE, '2');
stallBy[trigger]();
await sleep(500);
const isHeld = !fs.existsSync(process.env.HOLD_FILE);
fs.writeFileSync(keptFile, 'changed during the stall');
const deadline = performance.now() + 5000;
while (changeCount === 0 && performance.now() < deadline) await sleep(20);
console.log(JSON.stringify({ isHeld, longestPauseMs, changeCount }));
process.exit(0);
`;

test('watchPath follows a file whose folders do not exist yet, then an editor replacing it by rename', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-path-watch-'));
  const settingsPath = path.join(root, 'later', 'nested', 'settings.json');
  let changeCount = 0;
  const stop = watchPath(settingsPath, () => { changeCount += 1; }, { debounceMs: 20 });
  try {
    await waitForFsWatchToArm();
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, '{"model":"first"}');
    await waitFor(() => changeCount >= 1, 'the change once the file appeared', 2000);

    await waitForFsWatchToArm();
    const countBeforeRename = changeCount;
    const swapPath = `${settingsPath}.tmp`;
    fs.writeFileSync(swapPath, '{"model":"second"}');
    fs.renameSync(swapPath, settingsPath);
    await waitFor(() => changeCount > countBeforeRename, 'the change after the rename-over', 2000);

    await waitForFsWatchToArm();
    const countBeforeSecondRename = changeCount;
    fs.writeFileSync(swapPath, '{"model":"third"}');
    fs.renameSync(swapPath, settingsPath);
    await waitFor(() => changeCount > countBeforeSecondRename, 'the change after a second rename-over', 2000);
  } finally {
    stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchPath hears its file go when a folder several levels up is removed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-path-watch-'));
  const tablePath = path.join(root, 'base', 'home', 'doorman', '4000', 'tenants.json');
  fs.mkdirSync(path.dirname(tablePath), { recursive: true });
  fs.writeFileSync(tablePath, '{}');
  let changeCount = 0;
  const stop = watchPath(tablePath, () => { changeCount += 1; }, { debounceMs: 20 });
  try {
    await waitForFsWatchToArm();
    const countBeforeRemoval = changeCount;
    fs.rmSync(path.join(root, 'base'), { recursive: true });
    await waitFor(() => changeCount > countBeforeRemoval, 'the change once an ancestor was removed', 2000);
  } finally {
    stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchTree follows a folder created after the watch starts, down to a file in a new subfolder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-tree-watch-'));
  const skillsFolder = path.join(root, 'skills');
  let changeCount = 0;
  const stop = watchTree(skillsFolder, () => { changeCount += 1; }, { debounceMs: 20 });
  try {
    await waitForFsWatchToArm();
    fs.mkdirSync(skillsFolder);
    await waitFor(() => changeCount >= 1, 'the change once the folder appeared', 2000);

    await waitForFsWatchToArm();
    fs.mkdirSync(path.join(skillsFolder, 'reviewing'));
    await waitForFsWatchToArm();
    const countBeforeSkillFile = changeCount;
    fs.writeFileSync(path.join(skillsFolder, 'reviewing', 'SKILL.md'), '---\nname: reviewing\n---\n');
    await waitFor(() => changeCount > countBeforeSkillFile, 'the change inside the new subfolder', 2000);
  } finally {
    stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function holdingEnvironmentFor(root: string): Promise<Record<string, string>> {
  if (process.platform !== 'darwin') return {};
  const heldLibraryPath = path.join(root, 'held-fsevents.dylib');
  await execFileAsync('clang', ['-dynamiclib', '-framework', 'CoreServices', '-o', heldLibraryPath, HELD_FSEVENTS_SOURCE]);
  return { DYLD_INSERT_LIBRARIES: heldLibraryPath };
}

test('a stalled macOS file event service neither freezes the process nor hides a change made meanwhile', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-stalled-watch-'));
  try {
    const holdingEnvironment = await holdingEnvironmentFor(root);
    const probePath = path.join(root, 'probe.mjs');
    fs.writeFileSync(probePath, STALL_PROBE);
    for (const trigger of ['close', 'open']) {
      const probeRoot = path.join(root, trigger);
      fs.mkdirSync(probeRoot);
      const { stdout } = await execFileAsync(process.execPath, [probePath, probeRoot, PATH_WATCH_URL, trigger], {
        env: { ...process.env, ...holdingEnvironment, HOLD_FILE: path.join(probeRoot, 'hold') },
      });
      const { isHeld, longestPauseMs, changeCount } = JSON.parse(String(stdout));
      assert.equal(isHeld, process.platform === 'darwin', `${trigger}: only macOS has the call to hold`);
      assert.ok(longestPauseMs < 1000, `${trigger}: the process stood still for ${longestPauseMs} ms`);
      assert.ok(changeCount > 0, `${trigger}: the change made during the stall was heard`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
