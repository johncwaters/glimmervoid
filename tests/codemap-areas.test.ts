import './helpers/isolate-home.ts';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCodemapService } from '../server/codemap/codemap-wiring.ts';
import { createCodemapClient } from '../server/codemap/codemap-client.ts';
import { createStudioReposStore } from '../server/board-session/studio-repos-store.ts';
import { execFileAsync } from '../server/child-process-safe.ts';
import type { Board } from '../shared/contracts/whiteboard.ts';
import { waitFor } from './helpers/wait-for.ts';
import { openWhiteboardWiring } from './helpers/whiteboard-closables.ts';

const BOX_WIDTH = 220;
const MAP_REDRAW_DEADLINE_MS = 30_000;

function writeLibAndApp(folderDir: string): void {
  const writeSource = (repoPath: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(folderDir, repoPath)), { recursive: true });
    fs.writeFileSync(path.join(folderDir, repoPath), text);
  };
  for (let index = 0; index < 21; index++) writeSource(`lib/part${index}.ts`, `export const part${index} = ${index};`);
  for (let index = 0; index < 20; index++) writeSource(`app/screen${index}.ts`, `import { part${index} } from '../lib/part${index}.ts';\nexport const screen${index} = part${index};`);
}

async function createRepo(parentDir: string, repoName: string, packageFolders: readonly string[]): Promise<string> {
  const repoDir = path.join(parentDir, repoName);
  for (const packageFolder of packageFolders) writeLibAndApp(path.join(repoDir, packageFolder));
  await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
  await execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'map me'], { cwd: repoDir });
  return repoDir;
}

function areaSpanOf(board: Board, areaTitle: string): { left: number; right: number; boxIds: string[] } {
  const areaFrame = [...board.elements.values()].find((element) => element.kind === 'frame' && element.title === areaTitle);
  assert.ok(areaFrame?.kind === 'frame', `the board has an area frame titled ${areaTitle}`);
  const lefts = areaFrame.contains.flatMap((boxId) => {
    const box = board.elements.get(boxId);
    return box?.kind === 'box' && typeof box.place === 'object' && 'at' in box.place ? [box.place.at.x] : [];
  });
  return { left: Math.min(...lefts), right: Math.max(...lefts) + BOX_WIDTH, boxIds: areaFrame.contains };
}

test('repos and folders of one repo with the same folder names draw their own boxes side by side on one map board, a redraw of one leaves the others alone, and a removed or vanished area leaves and the rest close up', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-areas-'));
  const firstRepoDir = await createRepo(tmpDir, 'first', ['.']);
  const secondRepoDir = await createRepo(tmpDir, 'second', ['.']);
  const wiring = openWhiteboardWiring({ boardsRoot: path.join(tmpDir, 'boards') });
  const areas = createStudioReposStore({ filePath: path.join(tmpDir, 'studio-repos.json'), logger: console });
  const codemap = createCodemapService({ whiteboards: wiring, areas, specsRoot: path.join(tmpDir, 'specs') });
  const reader = { id: 'areas-reader', name: 'reader', project: firstRepoDir };
  const readBoard = async (): Promise<Board> => {
    const read = await wiring.readPlanBoard(reader, 'Code map');
    assert.ok(read.ok);
    return read.board;
  };
  const libBoxIdsOf = (board: Board) => [...board.elements.values()].filter((element) => element.kind === 'box' && element.title === 'lib').map((element) => element.id);

  assert.equal((await codemap.handle({ repoDir: firstRepoDir }, { sub: 'map' })).ok, true);
  assert.deepEqual(await areas.repos(), [], 'mapping a repo no one opened in Studio lists no area');
  assert.equal((await codemap.boxesOfSession(firstRepoDir, 'focus-session', ['lib/part0.ts'])).ok, false, 'a board ask from a repo not open in Studio is refused');
  assert.deepEqual(await areas.repos(), [], 'a refused board ask lists no area either');
  const unopenedRepoDir = await createRepo(tmpDir, 'unopened', ['.']);
  codemap.attachSession(Object.assign(new EventEmitter(), { id: 'outside-studio', path: unopenedRepoDir }));
  assert.ok(await codemap.openArea(firstRepoDir));
  assert.ok(await codemap.openArea(secondRepoDir));
  assert.equal((await codemap.handle({ repoDir: firstRepoDir }, { sub: 'map' })).ok, true);
  assert.equal((await codemap.handle({ repoDir: secondRepoDir }, { sub: 'map' })).ok, true);
  assert.equal(codemap.noticeOf(unopenedRepoDir), null, 'a session starting in a repo not open in Studio builds no map');
  assert.equal(await codemap.mapBoardIdOfRepo(firstRepoDir), await codemap.mapBoardIdOfRepo(secondRepoDir), 'both repos draw on the one map board');

  const drawn = await readBoard();
  assert.equal((await wiring.readPlanBoard({ id: 'second-reader', name: 'reader', project: secondRepoDir }, 'Code map')).ok, true, 'the shared Code map board stays readable by title from every repo open in Studio');
  assert.equal(libBoxIdsOf(drawn).length, 2, 'each repo draws its own lib box');
  const firstSpan = areaSpanOf(drawn, 'first');
  const secondSpan = areaSpanOf(drawn, 'second');
  assert.ok(firstSpan.right < secondSpan.left, `the second area starts right of the first (first ends ${firstSpan.right}, second starts ${secondSpan.left})`);
  assert.deepEqual(firstSpan.boxIds.filter((boxId) => secondSpan.boxIds.includes(boxId)), [], 'no box belongs to both areas');

  fs.mkdirSync(path.join(firstRepoDir, 'tools'));
  fs.writeFileSync(path.join(firstRepoDir, 'tools', 'build.ts'), "import { part0 } from '../lib/part0.ts';\nexport const built = part0;");
  fs.rmSync(path.join(firstRepoDir, 'app'), { recursive: true });
  await execFileAsync('git', ['add', '-A'], { cwd: firstRepoDir });
  await execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'swap app for tools'], { cwd: firstRepoDir });
  assert.equal((await codemap.handle({ repoDir: firstRepoDir }, { sub: 'map' })).ok, true);
  const redrawn = await readBoard();
  const appTitles = [...redrawn.elements.values()].filter((element) => element.kind === 'box' && element.title === 'app');
  assert.equal(appTitles.length, 1, 'the first repo swept its own app box and left the second repo its app box');
  assert.deepEqual(areaSpanOf(redrawn, 'second').boxIds.sort(), secondSpan.boxIds.sort(), 'a redraw of the first repo keeps every box of the second');

  assert.deepEqual(await codemap.removeArea(firstRepoDir), { ok: true });
  assert.deepEqual((await areas.repos()).map((listed) => listed.repoDir), [secondRepoDir], 'removing an area takes its repo off the stored list in the same step');
  await waitFor(async () => areaSpanOf(await readBoard(), 'second').left === firstSpan.left, 'the area after a removed one moves into its place', MAP_REDRAW_DEADLINE_MS);
  const afterRemoval = await readBoard();
  assert.equal([...afterRemoval.elements.values()].some((element) => element.kind === 'frame' && element.title === 'first'), false, 'the removed area has left the board');
  assert.equal(libBoxIdsOf(afterRemoval).length, 1);
  assert.equal(areaSpanOf(afterRemoval, 'second').left, firstSpan.left, 'the remaining area closes up to the start of the row');

  const packagesRepoDir = await createRepo(tmpDir, 'packages', ['web', 'api']);
  assert.ok(await codemap.openArea(path.join(packagesRepoDir, 'web')));
  assert.ok(await codemap.openArea(path.join(packagesRepoDir, 'api')));
  assert.equal((await codemap.handle({ repoDir: path.join(packagesRepoDir, 'web') }, { sub: 'map' })).ok, true);
  assert.equal((await codemap.handle({ repoDir: path.join(packagesRepoDir, 'api') }, { sub: 'map' })).ok, true);
  const withPackages = await readBoard();
  assert.equal(libBoxIdsOf(withPackages).length, 3, 'two folders of one git repo each keep their own lib box beside the second repo');
  assert.ok(areaSpanOf(withPackages, 'web').right < areaSpanOf(withPackages, 'api').left);

  const otherWebDir = await createRepo(path.join(tmpDir, 'other'), 'web', ['.']);
  assert.ok(await codemap.openArea(otherWebDir));
  assert.equal((await codemap.handle({ repoDir: otherWebDir }, { sub: 'map' })).ok, true);
  assert.equal((await areas.repos()).find((listed) => listed.repoDir === otherWebDir)?.repoName, 'web-2', 'a second repo with a taken folder name gets a name of its own');
  const namedBoxes = (await codemap.boxesOfStudioPaths('areas-reader', ['web-2/lib/part0.ts', path.join(otherWebDir, 'lib', 'part0.ts'), 'web/lib/part0.ts'])).boxIdByPath;
  assert.equal(namedBoxes['web-2/lib/part0.ts'], namedBoxes[path.join(otherWebDir, 'lib', 'part0.ts')], 'a repo name and an absolute path reach the same box');
  assert.notEqual(namedBoxes['web-2/lib/part0.ts'], namedBoxes['web/lib/part0.ts'], 'each repo name reaches its own area');

  const emptyRepoDir = path.join(tmpDir, 'empty');
  fs.mkdirSync(emptyRepoDir);
  await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: emptyRepoDir });
  assert.equal((await codemap.openArea(emptyRepoDir))?.repoName, 'empty');
  const emptyArea = (await codemap.studioAreas()).areas.find((area) => area.repoDir === emptyRepoDir);
  assert.match(emptyArea?.mapError ?? '', /no commit to map/, 'a repo opened in Studio whose map cannot be built is listed with the reason');
  assert.equal(emptyArea?.isMapFailed, true);

  fs.renameSync(secondRepoDir, path.join(tmpDir, 'second-moved'));
  assert.ok(await codemap.openArea(path.join(tmpDir, 'second-moved')));
  assert.equal((await codemap.handle({ repoDir: path.join(tmpDir, 'second-moved') }, { sub: 'map' })).ok, true);
  const hasSecondArea = async () => [...(await readBoard()).elements.values()].some((element) => element.kind === 'frame' && element.title === 'second');
  await waitFor(async () => !(await areas.repos()).some((listed) => listed.repoDir === secondRepoDir), 'a folder that is gone leaves the Studio repo list when the next repo joins', MAP_REDRAW_DEADLINE_MS);
  assert.equal(await hasSecondArea(), false, 'its area left the board before its repo left the list');
});

test('a repo with no branch agent folds to one card that keeps its place in the row, and opens when a branch starts there or the operator opens it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-folds-'));
  const firstRepoDir = await createRepo(tmpDir, 'first', ['.']);
  const secondRepoDir = await createRepo(tmpDir, 'second', ['.']);
  const wiring = openWhiteboardWiring({ boardsRoot: path.join(tmpDir, 'boards') });
  const busyRepoDirs = new Set<string>();
  const serviceFiles = { areasFilePath: path.join(tmpDir, 'studio-repos.json'), mapBoardFilePath: path.join(tmpDir, 'map-board.json') };
  const codemap = createCodemapService({ whiteboards: wiring, areas: createStudioReposStore({ filePath: serviceFiles.areasFilePath, logger: console }), mapBoardFilePath: serviceFiles.mapBoardFilePath, specsRoot: path.join(tmpDir, 'specs'), isAreaIdle: (repoDir) => !busyRepoDirs.has(repoDir) });
  const reader = { id: 'folds-reader', name: 'reader', project: firstRepoDir };
  const areaFrameOf = async (areaTitle: string) => {
    const read = await wiring.readPlanBoard(reader, await codemap.mapBoardIdOfRepo(firstRepoDir) ?? 'Code map');
    assert.ok(read.ok);
    const areaFrame = [...read.board.elements.values()].find((element) => element.kind === 'frame' && element.title === areaTitle);
    assert.ok(areaFrame?.kind === 'frame');
    const firstBox = read.board.elements.get(areaFrame.contains[0] ?? '');
    const collapsedFolderCount = [...read.board.elements.values()].filter((element) => element.kind === 'frame' && element.collapsed && element.id !== areaFrame.id && element.contains.some((boxId) => areaFrame.contains.includes(boxId))).length;
    return { id: areaFrame.id, isFolded: areaFrame.collapsed, cardTitle: firstBox?.kind === 'box' ? firstBox.title : null, left: firstBox?.kind === 'box' && typeof firstBox.place === 'object' && 'at' in firstBox.place ? firstBox.place.at.x : null, collapsedFolderCount };
  };
  const isAreaFolded = async (areaTitle: string): Promise<boolean | null> => {
    const read = await wiring.readPlanBoard(reader, await codemap.mapBoardIdOfRepo(firstRepoDir) ?? 'Code map');
    if (!read.ok) return null;
    const areaFrame = [...read.board.elements.values()].find((element) => element.kind === 'frame' && element.title === areaTitle);
    return areaFrame?.kind === 'frame' ? areaFrame.collapsed : null;
  };
  const untilFolded = async (areaTitle: string, isFolded: boolean) => {
    await waitFor(async () => (await isAreaFolded(areaTitle)) === isFolded, `the area of ${areaTitle} ${isFolded ? 'folds' : 'opens'}`, MAP_REDRAW_DEADLINE_MS);
    return areaFrameOf(areaTitle);
  };

  assert.ok(await codemap.openArea(firstRepoDir));
  assert.ok(await codemap.openArea(secondRepoDir));
  assert.equal((await codemap.handle({ repoDir: firstRepoDir }, { sub: 'map' })).ok, true);
  assert.equal((await codemap.handle({ repoDir: secondRepoDir }, { sub: 'map' })).ok, true);
  const foldedFirst = await untilFolded('first', true);
  const foldedSecond = await untilFolded('second', true);
  assert.deepEqual([foldedFirst.cardTitle, foldedFirst.collapsedFolderCount], ['first', 0], 'a folded area shows one card named for its repo and holds no folded folder of its own');
  assert.ok(foldedFirst.left !== null && foldedSecond.left !== null && foldedSecond.left - foldedFirst.left < 1000, 'folded areas sit side by side as cards');

  busyRepoDirs.add(firstRepoDir);
  assert.equal(await codemap.noteBranchesChanged(), true);
  const openedFirst = await areaFrameOf('first');
  assert.equal(openedFirst.isFolded, false, 'an area opens when a branch starts there');
  assert.ok(openedFirst.collapsedFolderCount > 0, 'an open area folds its own folders again');
  assert.ok(((await areaFrameOf('second')).left ?? 0) - (foldedFirst.left ?? 0) >= 1000, 'the area after one a branch opened has moved by the time the relayout resolves');
  assert.equal((await areaFrameOf('second')).isFolded, true);

  assert.deepEqual(await codemap.setFolderOpen(secondRepoDir, foldedSecond.id, true), { ok: true, isOpen: true });
  assert.equal((await untilFolded('second', false)).isFolded, false, 'the operator opens a folded area by its frame');
  assert.deepEqual(await codemap.setFolderOpen(secondRepoDir, foldedSecond.id, false), { ok: true, isOpen: false });
  assert.deepEqual(await codemap.setFolderOpen(firstRepoDir, foldedFirst.id, false), { ok: true, isOpen: true }, 'an area with a branch agent stays open when the board gathers it');
  busyRepoDirs.delete(firstRepoDir);
  assert.equal(await codemap.noteBranchesChanged(), true);
  assert.equal((await areaFrameOf('first')).isFolded, true, 'an area folds again when its last branch leaves');
  assert.equal((await areaFrameOf('second')).left, foldedSecond.left, 'the area after it is back in place by the time the relayout resolves');

  assert.deepEqual(await codemap.setFolderOpen(firstRepoDir, foldedFirst.id, true), { ok: true, isOpen: true });
  const [openFirstAtReply, movedSecondAtReply] = [await areaFrameOf('first'), await areaFrameOf('second')];
  assert.equal(openFirstAtReply.isFolded, false);
  assert.ok((movedSecondAtReply.left ?? 0) - (foldedFirst.left ?? 0) >= 1000, 'the area after an operator-opened one has moved by the time the open is answered');
  assert.deepEqual(await codemap.setFolderOpen(firstRepoDir, foldedFirst.id, false), { ok: true, isOpen: false });
  assert.equal((await areaFrameOf('second')).left, foldedSecond.left, 'the area after a folded one is back in place by the time the fold is answered');

  const restartedCodemap = createCodemapService({ whiteboards: wiring, areas: createStudioReposStore({ filePath: serviceFiles.areasFilePath, logger: console }), mapBoardFilePath: serviceFiles.mapBoardFilePath, specsRoot: path.join(tmpDir, 'specs'), isAreaIdle: () => true });
  assert.deepEqual(await restartedCodemap.setFolderOpen(firstRepoDir, foldedFirst.id, true), { ok: true, isOpen: true });
  assert.ok(((await areaFrameOf('second')).left ?? 0) - (foldedFirst.left ?? 0) >= 1000, 'after a restart, opening an area still moves the areas after it before the open is answered');
});

test('an area the board keeps refusing stays where it is while the others still move, and an operator fold elsewhere still succeeds', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-refused-'));
  const repoDirs = await Promise.all(['first', 'second', 'third'].map((repoName) => createRepo(tmpDir, repoName, ['.'])));
  const [firstRepoDir, , thirdRepoDir] = repoDirs;
  const wiring = openWhiteboardWiring({ boardsRoot: path.join(tmpDir, 'boards') });
  let isThirdRefused = false;
  const refusingWiring: typeof wiring = { ...wiring, putWithoutReadCheck: async (caller, boardId, ops) => (isThirdRefused && caller.project === thirdRepoDir ? { status: 503, body: { ok: false, error: 'refused' } } : wiring.putWithoutReadCheck(caller, boardId, ops)) };
  const codemap = createCodemapService({ whiteboards: refusingWiring, areas: createStudioReposStore({ filePath: path.join(tmpDir, 'studio-repos.json'), logger: console }), specsRoot: path.join(tmpDir, 'specs'), isAreaIdle: () => true });
  for (const repoDir of repoDirs) assert.ok(await codemap.openArea(repoDir));
  for (const repoDir of repoDirs) assert.equal((await codemap.handle({ repoDir }, { sub: 'map' })).ok, true);
  const readBoard = async () => {
    const read = await wiring.readPlanBoard({ id: 'refused-reader', name: 'reader', project: firstRepoDir }, await codemap.mapBoardIdOfRepo(firstRepoDir) ?? 'Code map');
    assert.ok(read.ok);
    return read.board;
  };
  const firstFrame = [...(await readBoard()).elements.values()].find((element) => element.kind === 'frame' && element.title === 'first');
  assert.ok(firstFrame);
  assert.deepEqual(await codemap.setFolderOpen(firstRepoDir, firstFrame.id, true), { ok: true, isOpen: true });
  const thirdWhileOpen = areaSpanOf(await readBoard(), 'third');

  isThirdRefused = true;
  assert.deepEqual(await codemap.setFolderOpen(firstRepoDir, firstFrame.id, false), { ok: true, isOpen: false }, 'the fold succeeds although an area after it is refused');
  const board = await readBoard();
  const [first, second, third] = [areaSpanOf(board, 'first'), areaSpanOf(board, 'second'), areaSpanOf(board, 'third')];
  assert.ok(first.right <= second.left && second.right <= third.left, 'no area covers another');
  assert.ok(second.left < thirdWhileOpen.left - 1000, 'the area between them moved left');
  assert.equal(third.left, thirdWhileOpen.left, 'the refused area stays where it was');
});

function createGate(): { passed: Promise<void>; open: () => void } {
  let open = () => {};
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { passed, open: () => open() };
}

test('a map check overtaken by a newer one answers only after its area is on the board', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-overtaken-'));
  const packagesRepoDir = await createRepo(tmpDir, 'packages', ['web', 'api']);
  const [webDir, apiDir] = [path.join(packagesRepoDir, 'web'), path.join(packagesRepoDir, 'api')];
  const wiring = openWhiteboardWiring({ boardsRoot: path.join(tmpDir, 'boards') });
  const [backgroundWebScan, askedWebScan, backgroundApiScan, webWrite] = [createGate(), createGate(), createGate(), createGate()];
  const [backgroundWebScanStarted, askedWebScanStarted, backgroundApiScanStarted, webWriteStarted] = [createGate(), createGate(), createGate(), createGate()];
  const heldScans = { [webDir]: [{ started: backgroundWebScanStarted, gate: backgroundWebScan }, { started: askedWebScanStarted, gate: askedWebScan }], [apiDir]: [{ started: backgroundApiScanStarted, gate: backgroundApiScan }] };
  const client = createCodemapClient();
  const heldClient: typeof client = { ...client, extract: async (repoDir, sha, base) => {
    const held = heldScans[repoDir]?.shift();
    held?.started.open();
    await held?.gate.passed;
    return client.extract(repoDir, sha, base);
  } };
  const heldWiring: typeof wiring = { ...wiring, putWithoutReadCheck: async (caller, boardId, ops) => {
    if (caller.project === webDir) webWriteStarted.open();
    if (caller.project === webDir) await webWrite.passed;
    return wiring.putWithoutReadCheck(caller, boardId, ops);
  } };
  const store = createStudioReposStore({ filePath: path.join(tmpDir, 'studio-repos.json'), logger: console });
  let reposRead = createGate();
  const areas: typeof store = { ...store, repos: () => {
    reposRead.open();
    return store.repos();
  } };
  const codemap = createCodemapService({ client: heldClient, whiteboards: heldWiring, areas, specsRoot: path.join(tmpDir, 'specs') });
  const areaTitlesOnBoard = async () => {
    const read = await wiring.readPlanBoard({ id: 'overtaken-reader', name: 'reader', project: webDir }, await codemap.mapBoardIdOfRepo(webDir) ?? '');
    assert.ok(read.ok);
    return [...read.board.elements.values()].flatMap((element) => (element.kind === 'frame' && ['web', 'api'].includes(element.title) ? [element.title] : [])).sort();
  };

  assert.ok(await codemap.openArea(webDir));
  assert.ok(await codemap.openArea(apiDir));
  await Promise.all([backgroundWebScanStarted.passed, backgroundApiScanStarted.passed]);
  const overtakenAnswer = codemap.handle({ repoDir: webDir }, { sub: 'map' });
  await askedWebScanStarted.passed;
  backgroundApiScan.open();
  await webWriteStarted.passed;
  reposRead = createGate();
  const areaTitlesAtAnswer = overtakenAnswer.then(areaTitlesOnBoard);
  askedWebScan.open();
  await Promise.race([areaTitlesAtAnswer, reposRead.passed]);
  webWrite.open();

  assert.deepEqual(await areaTitlesAtAnswer, ['api', 'web'], 'the overtaken answer waits for the area it answers for');
  backgroundWebScan.open();
});

test('a commit mapped while an older map is being drawn is on the board once its own check answers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-moved-'));
  const repoDir = await createRepo(tmpDir, 'moved', ['.']);
  const wiring = openWhiteboardWiring({ boardsRoot: path.join(tmpDir, 'boards') });
  let heldWrite: { started: ReturnType<typeof createGate>; gate: ReturnType<typeof createGate> } | null = null;
  const heldWiring: typeof wiring = { ...wiring, putWithoutReadCheck: async (caller, boardId, ops) => {
    heldWrite?.started.open();
    await heldWrite?.gate.passed;
    return wiring.putWithoutReadCheck(caller, boardId, ops);
  } };
  const store = createStudioReposStore({ filePath: path.join(tmpDir, 'studio-repos.json'), logger: console });
  let heldRepos: { started: ReturnType<typeof createGate>; gate: ReturnType<typeof createGate> } | null = null;
  const areas: typeof store = { ...store, repos: async () => {
    heldRepos?.started.open();
    await heldRepos?.gate.passed;
    return store.repos();
  } };
  const codemap = createCodemapService({ whiteboards: heldWiring, areas, specsRoot: path.join(tmpDir, 'specs') });
  const commitLibFile = async (fileName: string) => {
    fs.writeFileSync(path.join(repoDir, 'lib', fileName), 'export const added = 1;');
    await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
    await execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'add a file'], { cwd: repoDir });
  };
  const libLinesOnBoard = async () => {
    const read = await wiring.readPlanBoard({ id: 'moved-reader', name: 'reader', project: repoDir }, 'Code map');
    assert.ok(read.ok);
    return [...read.board.elements.values()].flatMap((element) => (element.kind === 'box' && element.title === 'lib' ? element.lines.map((line) => line.text) : [])).join('; ');
  };

  assert.ok(await codemap.openArea(repoDir));
  assert.equal((await codemap.handle({ repoDir }, { sub: 'map' })).ok, true);
  assert.match(await libLinesOnBoard(), /21 files/);

  await commitLibFile('second.ts');
  const write = { started: createGate(), gate: createGate() };
  heldWrite = write;
  const olderAnswer = codemap.handle({ repoDir }, { sub: 'map' });
  await write.started.passed;
  await commitLibFile('third.ts');
  const repos = { started: createGate(), gate: createGate() };
  heldRepos = repos;
  const newerAnswer = codemap.handle({ repoDir }, { sub: 'map' });
  await repos.started.passed;
  heldWrite = null;
  write.gate.open();
  await olderAnswer;
  heldRepos = null;
  repos.gate.open();

  assert.equal((await newerAnswer).ok, true);
  assert.match(await libLinesOnBoard(), /23 files/, 'the newer map is drawn, not taken for the one that was being written');
});

test('an overlay asked back while its removal is being drawn is on the board once the ask is answered', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-toggled-'));
  const repoDir = await createRepo(tmpDir, 'toggled', ['.']);
  const wiring = openWhiteboardWiring({ boardsRoot: path.join(tmpDir, 'boards') });
  const [removalStarted, removalWrite] = [createGate(), createGate()];
  let isRemovalHeld = false;
  const heldWiring: typeof wiring = { ...wiring, putWithoutReadCheck: async (caller, boardId, ops) => {
    if (isRemovalHeld) removalStarted.open();
    if (isRemovalHeld) await removalWrite.passed;
    return wiring.putWithoutReadCheck(caller, boardId, ops);
  } };
  const store = createStudioReposStore({ filePath: path.join(tmpDir, 'studio-repos.json'), logger: console });
  let reposReads = 0;
  let reposRead = createGate();
  const areas: typeof store = { ...store, repos: () => {
    reposReads += 1;
    reposRead.open();
    return store.repos();
  } };
  const changesOfSession = () => Promise.resolve({ name: 'toggler', repos: [{ root: repoDir, paths: ['lib/part0.ts'] }] });
  const codemap = createCodemapService({ whiteboards: heldWiring, areas, changesOfSession, specsRoot: path.join(tmpDir, 'specs') });
  const isOverlayOnBoard = async () => {
    const read = await wiring.readPlanBoard({ id: 'toggled-reader', name: 'reader', project: repoDir }, 'Code map');
    assert.ok(read.ok);
    return [...read.board.elements.values()].some((element) => element.kind === 'box' && element.title === 'Session toggler');
  };
  const showOverlay = () => codemap.handle({ repoDir }, { sub: 'overlay', layer: 'session', id: 'toggler' });

  assert.ok(await codemap.openArea(repoDir));
  assert.equal((await showOverlay()).ok, true);
  assert.equal(await isOverlayOnBoard(), true);

  isRemovalHeld = true;
  const removal = codemap.handle({ repoDir }, { sub: 'overlay', layer: 'none' });
  await removalStarted.passed;
  reposRead = createGate();
  let isAnswered = false;
  const shownAgain = showOverlay().finally(() => {
    isAnswered = true;
  });
  await reposRead.passed;
  await nextEventLoopTurn();
  const reposReadsAtRelease = reposReads;
  assert.equal(isAnswered, false, 'the ask is not answered while the removal is still being drawn');
  isRemovalHeld = false;
  removalWrite.open();

  assert.deepEqual([(await removal).ok, (await shownAgain).ok], [true, true]);
  assert.equal(reposReads, reposReadsAtRelease, 'the ask had read the repo list for the last time before the removal was released');
  assert.equal(await isOverlayOnBoard(), true, 'the overlay asked last is the one on the board');
});

test('studioAreas returns persisted repos immediately without awaiting extraction and refreshes them in the background', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-fast-open-'));
  const repoDir = await createRepo(tmpDir, 'fast-repo', ['.']);
  const wiring = openWhiteboardWiring({ boardsRoot: path.join(tmpDir, 'boards') });
  const areasFilePath = path.join(tmpDir, 'studio-repos.json');
  const mapBoardFilePath = path.join(tmpDir, 'map-board.json');
  const firstService = createCodemapService({ whiteboards: wiring, areas: createStudioReposStore({ filePath: areasFilePath, logger: console }), mapBoardFilePath, specsRoot: path.join(tmpDir, 'specs') });
  assert.ok(await firstService.openArea(repoDir));
  assert.equal((await firstService.handle({ repoDir }, { sub: 'map' })).ok, true);

  const extractStarted = createGate();
  const extractRelease = createGate();
  let extractCalls = 0;
  const slowClient = createCodemapClient();
  const gatedClient: typeof slowClient = {
    ...slowClient,
    extract: async (dir, sha, base) => {
      extractCalls += 1;
      extractStarted.open();
      await extractRelease.passed;
      return slowClient.extract(dir, sha, base);
    },
  };
  const restartedService = createCodemapService({ client: gatedClient, whiteboards: wiring, areas: createStudioReposStore({ filePath: areasFilePath, logger: console }), mapBoardFilePath, specsRoot: path.join(tmpDir, 'specs') });

  const [firstReply, secondReply] = await Promise.all([restartedService.studioAreas(), restartedService.studioAreas()]);
  assert.ok(firstReply.boardId !== null);
  assert.equal(firstReply.areas.length, 1);
  assert.equal(firstReply.areas[0]?.mapError, null);
  assert.equal(secondReply.boardId, firstReply.boardId);

  const boxesWhileRefreshing = await restartedService.boxesOfSession(repoDir, 'branch-1', []);
  assert.equal(boxesWhileRefreshing.ok, false);
  assert.equal(boxesWhileRefreshing.isMapFailed, false);

  await extractStarted.passed;
  assert.equal(extractCalls, 1, 'concurrent studioAreas and boxesOfSession calls deduplicate the background refresh');
  extractRelease.open();
  await waitFor(async () => (await restartedService.studioAreas()).areas[0]?.boxChoices.length > 0, 'background refresh warms boxChoices', MAP_REDRAW_DEADLINE_MS);

  const failingRepoDir = await createRepo(tmpDir, 'broken-repo', ['.']);
  const failingClient: typeof slowClient = { ...slowClient, extract: async () => { throw new Error('extract boom'); } };
  const failingService = createCodemapService({ client: failingClient, whiteboards: openWhiteboardWiring({ boardsRoot: path.join(tmpDir, 'broken-boards') }), areas: createStudioReposStore({ filePath: path.join(tmpDir, 'broken-repos.json'), logger: console }), mapBoardFilePath: path.join(tmpDir, 'broken-map-board.json'), specsRoot: path.join(tmpDir, 'specs') });
  assert.ok(await failingService.openArea(failingRepoDir));
  const firstFailed = (await failingService.studioAreas()).areas[0];
  const secondFailed = (await failingService.studioAreas()).areas[0];
  assert.equal(firstFailed?.isMapFailed, true);
  assert.equal(secondFailed?.isMapFailed, true, 'a failure-only stamp box does not trick studioAreas into skipping failure reporting');
});
