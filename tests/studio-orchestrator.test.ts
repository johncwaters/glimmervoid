import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAgentApiWiring } from '../server/agent-api-wiring.ts';
import { createBranchStepCards, createBranchWiring } from '../server/board-session/branch-wiring.ts';
import { ensureOrchestrator, studioHomeDir } from '../server/board-session/studio-main.ts';
import { createStudioReposStore } from '../server/board-session/studio-repos-store.ts';
import { execFileAsync } from '../server/child-process-safe.ts';
import { createCodemapService } from '../server/codemap/codemap-wiring.ts';
import { DEFAULT_CONFIG } from '../server/config-store.ts';
import type { GlimmervoidConfig, ProjectEntry } from '../server/config-store.ts';
import { repoIdPrefixOf } from '../server/core/codemap-graph-core.ts';
import { buildSrtSettings } from '../server/sandbox/core/sandbox-policy-core.ts';
import { createSessionDocsWiring } from '../server/session/session-docs-wiring.ts';
import { createMemoryAdmission, createSpawnGate } from '../server/spawn-gate.ts';
import { Session } from '../session/sessions.ts';
import { CODEMAP_ID_PREFIXES } from '../shared/contracts/whiteboard-ops-core.ts';
import { ParentLink } from '../shared/contracts/session.ts';
import { Op } from '../shared/contracts/whiteboard.ts';
import { fakePty } from './helpers/fake-pty.ts';
import { waitFor } from './helpers/wait-for.ts';
import { openWhiteboardWiring } from './helpers/whiteboard-closables.ts';

async function createRepoWithLibAndApp(parentDir: string, repoName: string): Promise<string> {
  const repoDir = path.join(parentDir, repoName);
  const writeSource = (repoPath: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(repoDir, repoPath)), { recursive: true });
    fs.writeFileSync(path.join(repoDir, repoPath), text);
  };
  for (let index = 0; index < 21; index++) writeSource(`lib/part${index}.ts`, `export const part${index} = ${index};`);
  for (let index = 0; index < 20; index++) writeSource(`app/screen${index}.ts`, `import { part${index} } from '../lib/part${index}.ts';\nexport const screen${index} = part${index};`);
  await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
  await execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'map me'], { cwd: repoDir });
  return repoDir;
}

test('the Orchestrator runs in the Studio home, lists every Studio repo from its code map, and starts a branch in the repo and box it names, which only it may do', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-orchestrator-'));
  const firstRepoDir = await createRepoWithLibAndApp(tmpDir, 'first');
  const secondRepoDir = await createRepoWithLibAndApp(tmpDir, 'second');
  const whiteboards = openWhiteboardWiring({ boardsRoot: path.join(tmpDir, 'boards') });
  const studioRepos = createStudioReposStore({ filePath: path.join(tmpDir, 'studio-repos.json'), logger: console });
  const codemap = createCodemapService({ whiteboards, areas: studioRepos, specsRoot: path.join(tmpDir, 'specs'), isMappedDir: (repoDir) => repoDir !== studioHomeDir() });
  const sessions = new Map<string, Session>();
  const createdProjects: ProjectEntry[] = [];
  const stepCards = createBranchStepCards({ boards: whiteboards, mapBoardIdOfRepo: (repoDir) => codemap.mapBoardIdOfRepo(repoDir), warn: () => {} });
  const createProjectSession = (args: { name: string; path: string; agent?: ProjectEntry['agent']; runSettings?: Partial<ProjectEntry> }) => {
    const project: ProjectEntry = { ...args.runSettings, id: `session-${createdProjects.length + 1}`, name: args.name, path: args.path, ...(args.agent ? { agent: args.agent } : {}) };
    createdProjects.push(project);
    const session = new Session({ id: project.id, name: project.name, path: project.path, isStudioMain: project.isStudioMain === true, parent: project.parent ?? null, ptySpawn: () => fakePty() });
    sessions.set(project.id, session);
    stepCards.attachSession(session);
    return { ok: true as const, project };
  };
  const branches = createBranchWiring({
    findSession: (sessionId) => sessions.get(sessionId) ?? null,
    listSessions: () => sessions.values(),
    listRepos: () => codemap.listedRepos(),
    repoOfBox: (boxId) => codemap.repoOfBox(boxId),
    branchAgentOf: async (repoKey) => (await studioRepos.repos()).find((listed) => listed.repoKey === repoKey)?.branchAgent ?? null,
    resolveTarget: (repoDir, about) => codemap.branchTargetOf(repoDir, about),
    createProjectSession,
    boards: whiteboards,
    mapBoardIdOfRepo: (repoDir) => codemap.mapBoardIdOfRepo(repoDir),
    warn: () => {},
  });
  const config: GlimmervoidConfig = { ...DEFAULT_CONFIG, agentApi: { enabled: true }, spawnedSessionsMax: 3, projects: [] };
  let budgetHoldReason: string | null = null;
  const memoryAdmission = createMemoryAdmission({ readHeadroom: () => Promise.resolve({ ok: true as const, headroomBytes: 64 * 1024 * 1024 * 1024 }), reserveBytesFor: () => 0, warn: () => {} });
  const agentApi = createAgentApiWiring({
    config,
    agentSessions: new Map<string, Session>(),
    listAllSessions: () => [...sessions.values()],
    listBoardSessions: () => [...sessions.values()],
    makeSession: () => { throw new Error('the Orchestrator starts branches, never an agent child'); },
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate: createSpawnGate({ memoryAdmission }),
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    memoryAdmission,
    codemap,
    startBranch: branches.spawn,
    budgetHoldReason: () => budgetHoldReason,
    logger: { warn: () => {} },
  });
  const spawn = (session: Session, request: Record<string, unknown>) => agentApi.handle(session, 'spawn', request);
  const errorOf = (reply: { body: unknown }) => String((reply.body as { error?: string }).error ?? '');

  const ensured = ensureOrchestrator(sessions.values(), createProjectSession, { dangerouslySkipPermissions: true });
  assert.ok(ensured.ok);
  const orchestrator = sessions.get(ensured.orchestratorId);
  assert.ok(orchestrator);
  assert.equal(orchestrator.path, studioHomeDir());
  assert.ok(fs.statSync(studioHomeDir()).isDirectory(), 'the Studio home exists before its session starts');
  assert.ok(!firstRepoDir.startsWith(studioHomeDir()) && !studioHomeDir().startsWith(firstRepoDir), 'the Studio home is outside every repo');
  assert.deepEqual(ensureOrchestrator(sessions.values(), createProjectSession, {}), { ok: true, orchestratorId: orchestrator.id, isCreated: false }, 'a second ensure reuses the one Orchestrator');

  assert.equal((await agentApi.handle(orchestrator, 'codemap', { sub: 'map' })).status, 404, 'with no Studio repo the Orchestrator has no index');
  assert.ok(await codemap.openArea(firstRepoDir));
  assert.ok(await codemap.openArea(secondRepoDir));
  assert.equal((await codemap.handle({ repoDir: firstRepoDir }, { sub: 'map' })).ok, true);
  assert.equal((await codemap.handle({ repoDir: secondRepoDir }, { sub: 'map' })).ok, true);
  const [firstRepo, secondRepo] = await codemap.listedRepos();
  assert.ok(firstRepo && secondRepo);
  await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: studioHomeDir() });
  await execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'a home inside a repo'], { cwd: studioHomeDir() });
  assert.equal((await codemap.handle({ repoDir: studioHomeDir() }, { sub: 'map' })).ok, false);
  assert.equal((await codemap.listedRepos()).some((listed) => listed.repoDir === studioHomeDir()), false, 'the Studio home never becomes a map area, even inside a git work tree');

  const index = await agentApi.handle(orchestrator, 'codemap', { sub: 'map' });
  assert.equal(index.status, 200);
  const indexText = String((index.body as { text?: string }).text);
  assert.match(indexText, new RegExp(`Repo first \\(key ${firstRepo.repoKey}\\) at ${firstRepoDir}\\n[\\s\\S]*lib \\(21, in 1\\)[\\s\\S]*Repo second \\(key ${secondRepo.repoKey}\\) at ${secondRepoDir}`));
  assert.equal((await agentApi.handle(orchestrator, 'codemap', { sub: 'check' })).status, 400, 'a per-checkout action is refused for a session with no checkout');

  assert.equal((await spawn(orchestrator, { prompt: 'fix the parts' })).status, 400, 'the Orchestrator names a repo and a box');
  const unknownRepo = await spawn(orchestrator, { prompt: 'fix the parts', repo: 'third', about: 'lib' });
  assert.equal(unknownRepo.status, 409);
  assert.match(errorOf(unknownRepo), new RegExp(`third is not a Studio repo; the Studio repos are first \\(${firstRepo.repoKey}\\), second \\(${secondRepo.repoKey}\\)`));
  assert.match(errorOf(await spawn(orchestrator, { prompt: 'fix the parts', repo: 'second', about: 'nowhere' })), /nowhere is not a folder, module or file on the code map of second/);

  budgetHoldReason = 'the daily budget is spent';
  const held = await spawn(orchestrator, { prompt: 'fix the parts', repo: 'second', about: 'lib' });
  assert.equal(held.status, 429, 'a budget hold stops the Orchestrator like any agent');
  assert.equal(createdProjects.length, 1);
  budgetHoldReason = null;
  const started = await spawn(orchestrator, { prompt: 'fix the parts', repo: 'second', about: 'lib' });
  assert.equal(started.status, 200, errorOf(started));
  const secondBranch = sessions.get(String((started.body as { sessionId?: string }).sessionId));
  assert.ok(secondBranch);
  assert.equal(secondBranch.path, secondRepoDir, 'the branch runs in the repo the Orchestrator named');
  assert.equal(secondBranch.parent?.sessionId, orchestrator.id);
  assert.equal(secondBranch.parent?.box?.title, 'lib');
  assert.equal(secondBranch.parent?.box?.repoName, 'second', 'the branch link names its repo for the log and the address chip');
  assert.ok(secondBranch.parent?.box?.id.startsWith(repoIdPrefixOf(CODEMAP_ID_PREFIXES.map, secondRepo.repoKey)), 'the branch sits on a box of that repo area');
  assert.equal(createdProjects.at(-1)?.startSha, undefined, 'a branch starts from its repo integration branch, not from a pinned commit');
  assert.equal(createdProjects.at(-1)?.agentSetup, undefined, 'a repo with no branch agent set runs its branches on the agent of the Orchestrator');
  assert.match(secondBranch.chatOutboxEntries[0]?.text ?? '', /^You are a branch of the session Orchestrator, working in second on lib\. .* The operator asks: fix the parts$/);

  assert.match(errorOf(await spawn(orchestrator, { prompt: 'more parts', repo: secondRepo.repoKey, about: 'lib/part3.ts' })), /already works on lib in second/);
  const mapCaller = { id: 'test', name: 'test', project: secondRepoDir };
  const mapBoardOf = async (repoDir: string) => {
    const boardId = await codemap.mapBoardIdOfRepo(repoDir);
    assert.ok(boardId);
    const read = await whiteboards.readPlanBoard({ ...mapCaller, project: repoDir }, boardId);
    assert.ok(read.ok);
    return read.board;
  };
  const madeStepId = secondBranch.parent?.box?.stepId;
  assert.ok(madeStepId, 'a branch started with no step gets a step card of its own');
  const madeStep = (await mapBoardOf(secondRepoDir)).elements.get(madeStepId);
  assert.equal(madeStep?.kind === 'box' ? madeStep.step?.status : null, 'building');
  assert.ok([...(await mapBoardOf(secondRepoDir)).elements.valuesOfKind('wire')].some((wire) => wire.from === madeStepId && wire.to === secondBranch.parent?.box?.id), 'the new step card is wired to the module box of the branch');
  secondBranch.emit('commits-landed', { repoDir: secondRepoDir, fromSha: 'a', toSha: 'b' });
  await waitFor(async () => {
    const landedStep = (await mapBoardOf(secondRepoDir)).elements.get(madeStepId);
    return landedStep?.kind === 'box' && landedStep.step?.status === 'landed';
  }, 'the step card ticks landed when the branch work lands');

  const firstMapBoardId = await codemap.mapBoardIdOfRepo(firstRepoDir);
  assert.ok(firstMapBoardId);
  const putPlan = await whiteboards.putWithoutReadCheck({ ...mapCaller, project: firstRepoDir }, firstMapBoardId, [Op.parse({ op: 'add', element: { kind: 'box', id: 'plan-part3', title: 'Fix part 3', place: 'plan', step: { status: 'planned' } } })]);
  assert.equal(putPlan.body.ok, true, JSON.stringify(putPlan.body));
  assert.match(errorOf(await spawn(orchestrator, { prompt: 'fix a part', repo: firstRepo.repoKey, about: 'lib/part3.ts', step: 'nowhere' })), /nowhere is not a plan step box on the code map/);
  await studioRepos.setBranchAgent(firstRepo.repoKey, { agentId: 'codex', accountId: null, setup: { agent: 'codex', model: 'gpt-5.2-codex', options: [] } });
  await assert.rejects(studioRepos.setBranchAgent(firstRepo.repoKey, { agentId: '', accountId: null, setup: null }), 'a blank agent never reaches studio-repos.json, where it would hide the repo on the next start');
  const byFile = await spawn(orchestrator, { prompt: 'fix a part', repo: firstRepo.repoKey, about: 'lib/part3.ts', step: 'plan-part3' });
  assert.equal(byFile.status, 200, 'the same folder name in another repo is free');
  assert.equal(sessions.get(String((byFile.body as { sessionId?: string }).sessionId))?.parent?.box?.stepId, 'plan-part3', 'a branch started for a named step takes that card');
  const namedStep = (await mapBoardOf(firstRepoDir)).elements.get('plan-part3');
  assert.equal(namedStep?.kind === 'box' ? namedStep.step?.status : null, 'building');
  assert.equal(createdProjects.at(-1)?.agent, 'codex', 'a branch runs the agent set for its repo');
  assert.deepEqual(createdProjects.at(-1)?.agentSetup, { agent: 'codex', model: 'gpt-5.2-codex', options: [], instructions: '' }, 'a branch runs the model set for its repo');
  assert.equal(sessions.get(String((byFile.body as { sessionId?: string }).sessionId))?.path, firstRepoDir);

  const appBoxId = (await codemap.branchTargetOf(secondRepoDir, { repoPath: 'app' }));
  assert.ok(appBoxId.ok);
  const fromBoard = await branches.spawn({ orchestratorId: orchestrator.id, place: { boxId: appBoxId.boxId }, prompt: 'tidy the screens' });
  assert.ok(fromBoard.ok);
  assert.equal(sessions.get(fromBoard.sessionId)?.path, secondRepoDir, 'a box on the board names its own repo');

  const overCap = await spawn(orchestrator, { prompt: 'tidy more screens', repo: 'first', about: 'app' });
  assert.equal(overCap.status, 200, errorOf(overCap));
  assert.match(String((overCap.body as { advice?: string }).advice), /4 branches are live now, past the 3 that spawnedSessionsMax recommends/);
  assert.equal((await spawn(secondBranch, { prompt: 'help me' })).status, 403, 'a branch starts no session');
  const focusSession = new Session({ id: 'focus', name: 'focus', path: firstRepoDir, ptySpawn: () => fakePty() });
  sessions.set(focusSession.id, focusSession);
  assert.equal((await spawn(focusSession, { prompt: 'help me', repo: 'second', about: 'lib' })).status, 400, 'only the Orchestrator places a session by repo and box');
  assert.equal((await branches.spawn({ orchestratorId: focusSession.id, place: { boxId: appBoxId.boxId }, prompt: 'tidy' })).ok, false);
  for (const session of sessions.values()) session.destroy();
});

async function openStudioWithOneRepo() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-step-cards-'));
  const repoDir = await createRepoWithLibAndApp(tmpDir, 'alpha');
  const whiteboards = openWhiteboardWiring({ boardsRoot: path.join(tmpDir, 'boards') });
  const studioRepos = createStudioReposStore({ filePath: path.join(tmpDir, 'studio-repos.json'), logger: console });
  const codemap = createCodemapService({ whiteboards, areas: studioRepos, specsRoot: path.join(tmpDir, 'specs'), isMappedDir: (candidateDir) => candidateDir !== studioHomeDir() });
  const sessions = new Map<string, Session>();
  const createdProjects: ProjectEntry[] = [];
  const openStepCards = () => createBranchStepCards({ boards: whiteboards, mapBoardIdOfRepo: (dir) => codemap.mapBoardIdOfRepo(dir), warn: () => {} });
  let stepCards = openStepCards();
  const register = (session: Session) => {
    sessions.set(session.id, session);
    stepCards.attachSession(session);
    return session;
  };
  const createProjectSession = (args: { name: string; path: string; runSettings?: Partial<ProjectEntry> }) => {
    const project: ProjectEntry = { ...args.runSettings, id: `session-${createdProjects.length + 1}`, name: args.name, path: args.path };
    createdProjects.push(project);
    register(new Session({ id: project.id, name: project.name, path: project.path, isStudioMain: project.isStudioMain === true, parent: project.parent ?? null, ptySpawn: () => fakePty() }));
    return { ok: true as const, project };
  };
  const branchDeps = {
    findSession: (sessionId: string) => sessions.get(sessionId) ?? null,
    listSessions: () => sessions.values(),
    listRepos: () => codemap.listedRepos(),
    repoOfBox: (boxId: string) => codemap.repoOfBox(boxId),
    branchAgentOf: async () => null,
    resolveTarget: (dir: string, about: Parameters<typeof codemap.branchTargetOf>[1]) => codemap.branchTargetOf(dir, about),
    createProjectSession,
    boards: whiteboards,
    mapBoardIdOfRepo: (dir: string) => codemap.mapBoardIdOfRepo(dir),
    warn: () => {},
  };
  const branches = createBranchWiring(branchDeps);
  const ensured = ensureOrchestrator(sessions.values(), createProjectSession, { dangerouslySkipPermissions: true });
  assert.ok(ensured.ok);
  assert.ok(await codemap.openArea(repoDir));
  assert.equal((await codemap.handle({ repoDir }, { sub: 'map' })).ok, true);
  const [repo] = await codemap.listedRepos();
  assert.ok(repo);
  const mapCaller = { id: 'test', name: 'test', project: repoDir };
  const stepStatusOf = async (stepId: string) => {
    const boardId = await codemap.mapBoardIdOfRepo(repoDir);
    assert.ok(boardId);
    const read = await whiteboards.readPlanBoard(mapCaller, boardId);
    assert.ok(read.ok);
    const element = read.board.elements.get(stepId);
    return element?.kind === 'box' ? element.step?.status ?? null : 'gone';
  };
  const addPlannedStep = async (stepId: string) => {
    const boardId = await codemap.mapBoardIdOfRepo(repoDir);
    assert.ok(boardId);
    const put = await whiteboards.putWithoutReadCheck(mapCaller, boardId, [Op.parse({ op: 'add', element: { kind: 'box', id: stepId, title: `Do ${stepId}`, place: 'plan', step: { status: 'planned' } } })]);
    assert.equal(put.body.ok, true, JSON.stringify(put.body));
  };
  const spawnBranch = async (about: string, step?: string) => {
    const spawned = await branches.spawn({ orchestratorId: ensured.orchestratorId, place: { repo: repo.repoKey, about }, prompt: `fix ${about}`, ...(step === undefined ? {} : { step }) });
    assert.ok(spawned.ok, JSON.stringify(spawned));
    const branch = sessions.get(spawned.sessionId);
    const stepId = branch?.parent?.box?.stepId;
    assert.ok(branch && stepId);
    return { branch, stepId };
  };
  const restartStepCards = () => {
    stepCards = openStepCards();
  };
  return { repoDir, whiteboards, codemap, sessions, createdProjects, branches, branchDeps, orchestratorId: ensured.orchestratorId, repo, register, restartStepCards, stepStatusOf, addPlannedStep, spawnBranch };
}

test('a branch resumed after a restart still ticks its step card landed when its work lands', async () => {
  const studio = await openStudioWithOneRepo();
  const { branch, stepId } = await studio.spawnBranch('app');
  const savedProject = JSON.parse(JSON.stringify(studio.createdProjects.find((project) => project.id === branch.id))) as ProjectEntry;
  branch.destroy('server_stopped');
  assert.equal(await studio.stepStatusOf(stepId), 'building', 'a server stop is not the end of the branch');
  studio.restartStepCards();
  const resumed = studio.register(new Session({ id: savedProject.id, name: savedProject.name, path: savedProject.path, parent: ParentLink.parse(savedProject.parent), ptySpawn: () => fakePty() }));
  resumed.emit('commits-landed', { id: resumed.id, repoDir: studio.repoDir, fromSha: 'a', toSha: 'b' });
  await waitFor(async () => (await studio.stepStatusOf(stepId)) === 'landed', 'the resumed branch ticks its card landed');
  for (const session of studio.sessions.values()) session.destroy();
});

test('a branch closed before its work lands sets its step card and a named step back to planned', async () => {
  const studio = await openStudioWithOneRepo();
  const made = await studio.spawnBranch('lib');
  await studio.addPlannedStep('plan-app');
  const named = await studio.spawnBranch('app', 'plan-app');
  assert.equal(await studio.stepStatusOf('plan-app'), 'building');
  made.branch.destroy();
  named.branch.destroy();
  await waitFor(async () => (await studio.stepStatusOf(made.stepId)) === 'planned' && (await studio.stepStatusOf('plan-app')) === 'planned', 'both cards are planned again once their branches close unlanded');
  for (const session of studio.sessions.values()) session.destroy();
});

test('a branch still starts with no step card when the code map board cannot be found, and a named step is refused', async () => {
  const studio = await openStudioWithOneRepo();
  await studio.addPlannedStep('plan-lib');
  const mapBoardId = await studio.codemap.mapBoardIdOfRepo(studio.repoDir);
  assert.ok(mapBoardId);
  await studio.whiteboards.handleOperator.remove(mapBoardId);
  await studio.whiteboards.handleOperator.create('Code map');
  await studio.whiteboards.handleOperator.create('Code map');
  await assert.rejects(studio.codemap.mapBoardIdOfRepo(studio.repoDir), /boards are titled Code map/);
  const unnamed = await studio.branches.spawn({ orchestratorId: studio.orchestratorId, place: { repo: studio.repo.repoKey, about: 'lib' }, prompt: 'fix lib' });
  assert.ok(unnamed.ok, JSON.stringify(unnamed));
  assert.equal(studio.sessions.get(unnamed.sessionId)?.parent?.box?.stepId, null);
  const named = await studio.branches.spawn({ orchestratorId: studio.orchestratorId, place: { repo: studio.repo.repoKey, about: 'app' }, prompt: 'fix app', step: 'plan-lib' });
  assert.equal(named.ok, false);
  assert.match(named.ok ? '' : named.error, /boards are titled Code map/);
  for (const session of studio.sessions.values()) session.destroy();
});

test('a whiteboard run on the code map leaves a step held by a live branch building, and a held step is refused to a second branch', async () => {
  const studio = await openStudioWithOneRepo();
  await studio.addPlannedStep('plan-lib');
  const { stepId } = await studio.spawnBranch('lib', 'plan-lib');
  const memoryAdmission = createMemoryAdmission({ readHeadroom: () => Promise.resolve({ ok: true as const, headroomBytes: 64 * 1024 * 1024 * 1024 }), reserveBytesFor: () => 0, warn: () => {} });
  const madeChildNames: string[] = [];
  const agentApi = createAgentApiWiring({
    config: { ...DEFAULT_CONFIG, agentApi: { enabled: true }, spawnedSessionsMax: 3, projects: [] },
    agentSessions: new Map<string, Session>(),
    listAllSessions: () => [...studio.sessions.values()],
    listBoardSessions: () => [...studio.sessions.values()],
    makeSession: (options: { name: string }) => {
      madeChildNames.push(options.name);
      throw new Error('a plan run must not start a session for a step a branch holds');
    },
    wireSessionEvents: () => {},
    closeSessionDataClients: () => {},
    broadcastControl: () => {},
    spawnGate: createSpawnGate({ memoryAdmission }),
    sessionDocs: createSessionDocsWiring({ broadcastControl: () => {} }),
    memoryAdmission,
    codemap: studio.codemap,
    whiteboards: studio.whiteboards,
    startBranch: studio.branches.spawn,
    budgetHoldReason: () => null,
    logger: { warn: () => {} },
  });
  const orchestrator = studio.sessions.get(studio.orchestratorId);
  assert.ok(orchestrator);
  const mapBoardId = await studio.codemap.mapBoardIdOfRepo(studio.repoDir);
  assert.ok(mapBoardId);
  await agentApi.handle(orchestrator, 'whiteboard', { sub: 'run', board: mapBoardId });
  assert.equal(await studio.stepStatusOf(stepId), 'building');
  assert.deepEqual(madeChildNames, []);
  const second = await studio.branches.spawn({ orchestratorId: studio.orchestratorId, place: { repo: studio.repo.repoKey, about: 'app' }, prompt: 'fix app', step: stepId });
  assert.equal(second.ok, false, 'a step a live branch builds is not handed to a second one');
  for (const session of studio.sessions.values()) session.destroy();
});

test('the sandbox of the Orchestrator lets it write its Studio home and read a repo, and gives it no write access to any repo', () => {
  const root = path.join(os.tmpdir(), 'studio-orchestrator-policy');
  const glimmervoidHome = path.join(root, 'home', '.glimmervoid');
  const studioHome = path.join(glimmervoidHome, 'studio-home');
  const repoDir = path.join(root, 'projects', 'first');
  const { filesystem } = buildSrtSettings({
    homeDir: path.join(root, 'home'),
    glimmervoidHome,
    stateRoot: glimmervoidHome,
    secretPaths: [],
    agent: 'claude-code',
    accountFolder: null,
    sealedLoginHomes: [],
    sealedLoginHomeCarveOuts: [],
    userId: os.userInfo().uid,
    worktree: studioHome,
    gitRepositories: [],
    sessionTempFolder: path.join(glimmervoidHome, 'session-temp'),
    readableFiles: [],
    extraAllowedHosts: [],
    enableWeakerNetworkIsolation: false,
    credentialProxy: null,
    hiddenFolders: [studioHome],
    ownFolders: [],
  });
  const isInside = (parent: string, child: string) => child === parent || child.startsWith(`${parent}${path.sep}`);
  assert.ok(filesystem.allowRead.includes(studioHome), 'its own folder is readable though the Glimmervoid home around it is not');
  assert.ok(filesystem.allowWrite.includes(studioHome));
  assert.equal(filesystem.denyRead.some((denied) => isInside(denied, repoDir)), false, 'no read rule hides a repo');
  assert.equal(filesystem.allowWrite.some((allowed) => isInside(allowed, repoDir) || isInside(repoDir, allowed)), false, 'no write rule reaches a repo');
});

test('a Studio home that cannot be made fails the Orchestrator start with that error and starts no session', () => {
  const isolatedHome = process.env.GLIMMERVOID_HOME;
  const blockedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-home-blocked-'));
  process.env.GLIMMERVOID_HOME = blockedHome;
  try {
    fs.writeFileSync(studioHomeDir(), 'a file where the Studio home should be');
    const createdSessionNames: string[] = [];
    const ensured = ensureOrchestrator([], (launch) => {
      createdSessionNames.push(launch.name);
      return { ok: false, error: 'not reached' };
    }, {});
    assert.equal(ensured.ok, false);
    assert.match(ensured.ok ? '' : ensured.error, new RegExp(path.basename(studioHomeDir())));
    assert.deepEqual(createdSessionNames, []);
  } finally {
    process.env.GLIMMERVOID_HOME = isolatedHome;
    fs.rmSync(blockedHome, { recursive: true, force: true });
  }
});
