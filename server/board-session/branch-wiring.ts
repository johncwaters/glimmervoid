import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ProjectEntry } from '../config-store.ts';
import { branchParentIdOf } from '../../shared/parent-link.ts';
import type { ParentLink } from '../../shared/contracts/session.ts';
import { branchPromptOf, overlappingBranchTitle } from '../../shared/board-branch-core.ts';
import type { BranchAbout, BranchTarget } from '../../shared/board-branch-core.ts';
import type { StudioBranchAgent } from '../../shared/contracts/studio-repos.ts';
import { createKeyedSerialQueue } from '../spawn-gate.ts';
import type { Session } from '../../session/sessions.ts';
import { Op } from '../../shared/contracts/whiteboard.ts';
import type { Step } from '../../shared/contracts/whiteboard.ts';
import type { WhiteboardPort } from '../whiteboard/whiteboard-wiring.ts';
import type { SessionEndCause } from '../../shared/contracts/telemetry.ts';
import { errorMessage } from '../../shared/text.ts';

type CreateProjectSession = (args: {
  name: string;
  path: string;
  agent?: ProjectEntry['agent'];
  dangerouslySkipPermissions?: boolean;
  saneYolo?: boolean;
  requireExistingPath?: boolean;
  accountId?: string | null;
  runSettings?: Partial<ProjectEntry>;
}) => { ok: true; project: ProjectEntry } | { ok: false; error: string };

interface BranchRepo {
  repoKey: string;
  repoName: string;
  repoDir: string;
}

interface BranchWiringDeps {
  findSession: (sessionId: string) => Session | null;
  listSessions: () => Iterable<Session>;
  listRepos: () => Promise<readonly BranchRepo[]>;
  repoOfBox: (boxId: string) => Promise<BranchRepo | null>;
  branchAgentOf: (repoKey: string) => Promise<StudioBranchAgent | null>;
  resolveTarget: (repoDir: string, about: BranchAbout) => Promise<BranchTarget>;
  createProjectSession: CreateProjectSession;
  boards: Pick<WhiteboardPort, 'readPlanBoard' | 'putWithoutReadCheck'> | null;
  mapBoardIdOfRepo: (repoDir: string) => Promise<string | null>;
  warn: (message: string) => void;
}

type BranchPlace = { boxId: string } | { repo: string; about: string };

interface BranchSpawnRequest {
  orchestratorId: string;
  place: BranchPlace;
  prompt: string;
  step?: string;
}

type BranchSpawnOutcome = { ok: true; sessionId: string; name: string; repoName: string; title: string } | { ok: false; error: string };

type PlacedRepo = { ok: true; repo: BranchRepo; about: BranchAbout } | { ok: false; error: string };

type StepStatus = Step['status'];

interface StepCard {
  stepId: string;
  release: () => Promise<void>;
}

type ClaimedStepCard = { ok: true; card: StepCard | null } | { ok: false; error: string };

type StepBoards = Pick<WhiteboardPort, 'readPlanBoard' | 'putWithoutReadCheck'>;

interface WhiteboardCaller {
  id: string;
  name: string;
  project: string;
}

type PutOutcome = { ok: true } | { ok: false; error: string };

interface BranchStepCardsDeps {
  boards: StepBoards | null;
  mapBoardIdOfRepo: (repoDir: string) => Promise<string | null>;
  warn: (message: string) => void;
}

const STEP_TITLE_MAX_CHARS = 60;

const NO_REPOS_TEXT = 'Studio has no repo yet; the operator adds one by opening it in Studio.';

function namedRepoOf(repos: readonly BranchRepo[], named: string): { ok: true; repo: BranchRepo } | { ok: false; error: string } {
  const wanted = named.trim().toLowerCase();
  const listedText = repos.map((repo) => `${repo.repoName} (${repo.repoKey})`).join(', ');
  if (repos.length === 0) return { ok: false, error: NO_REPOS_TEXT };
  const namedRepo = repos.find((repo) => repo.repoKey.toLowerCase() === wanted || repo.repoName.toLowerCase() === wanted || repo.repoDir.toLowerCase() === wanted);
  if (namedRepo) return { ok: true, repo: namedRepo };
  return { ok: false, error: `${named} is not a Studio repo; the Studio repos are ${listedText}` };
}

function stepTitleOf(prompt: string): string {
  const firstLine = prompt.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).find((line) => line.length > 0) ?? '';
  if (firstLine.length <= STEP_TITLE_MAX_CHARS) return firstLine;
  const clipped = firstLine.slice(0, STEP_TITLE_MAX_CHARS);
  const lastSpace = clipped.lastIndexOf(' ');
  return (lastSpace > 0 ? clipped.slice(0, lastSpace) : clipped).trim();
}

function liveBranchesHoldingStep(sessions: Iterable<Session>, stepId: string): Session[] {
  return [...sessions].filter((session) => !session._destroyed && branchParentIdOf(session.parent) !== null && session.parent?.box?.stepId === stepId);
}

async function putStepOps(boards: StepBoards, caller: WhiteboardCaller, boardId: string, ops: readonly unknown[]): Promise<PutOutcome> {
  const parsed = z.array(Op).safeParse(ops);
  if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error) };
  try {
    const reply = await boards.putWithoutReadCheck(caller, boardId, parsed.data);
    return reply.body.ok ? { ok: true } : { ok: false, error: reply.body.error };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function createBranchStepCards({ boards, mapBoardIdOfRepo, warn }: BranchStepCardsDeps) {
  async function setStepStatus(branch: Session, stepId: string, status: StepStatus, onlyFromStatus: StepStatus | null): Promise<void> {
    if (!boards) return;
    const boardId = await mapBoardIdOfRepo(branch.path);
    if (boardId === null) return;
    const caller = { id: branch.id, name: branch.name, project: branch.path };
    if (onlyFromStatus !== null) {
      const read = await boards.readPlanBoard(caller, boardId);
      if (!read.ok) return;
      const card = read.board.elements.get(stepId);
      if (card?.kind !== 'box' || card.step?.status !== onlyFromStatus) return;
    }
    const written = await putStepOps(boards, caller, boardId, [{ op: 'set', id: stepId, fields: { step: { status } } }]);
    if (!written.ok) warn(`[branch-wiring] could not mark the step ${stepId} ${status}: ${written.error}`);
  }

  function attachSession(branch: Session): void {
    const stepId = branch.parent?.box?.stepId;
    if (!stepId || branchParentIdOf(branch.parent) === null) return;
    let pendingWrites = Promise.resolve();
    const queueStatus = (status: StepStatus, onlyFromStatus: StepStatus | null) => {
      pendingWrites = pendingWrites
        .then(() => setStepStatus(branch, stepId, status, onlyFromStatus))
        .catch((error: unknown) => warn(`[branch-wiring] could not mark the step ${stepId} ${status}: ${errorMessage(error)}`));
    };
    branch.on('commits-landed', () => queueStatus('landed', null));
    branch.once('teardown', ({ cause }: { cause: SessionEndCause }) => {
      if (cause === 'removed') queueStatus('planned', 'building');
    });
  }

  return { attachSession };
}

function createBranchWiring({ findSession, listSessions, listRepos, repoOfBox, branchAgentOf, resolveTarget, createProjectSession, boards, mapBoardIdOfRepo, warn }: BranchWiringDeps) {
  const spawnsByRepoKey = createKeyedSerialQueue();

  async function claimStepCard(orchestrator: Session, repo: BranchRepo, target: { boxId: string; title: string }, request: BranchSpawnRequest): Promise<ClaimedStepCard> {
    const located = await mapBoardOf(repo);
    if (!located.ok) return cardlessOrRefused(request, located.error);
    if (!boards || located.boardId === null) return cardlessOrRefused(request, `the code map board of ${repo.repoName} is not open`);
    const boardId = located.boardId;
    const caller = { id: orchestrator.id, name: orchestrator.name, project: repo.repoDir };
    const put = (ops: readonly unknown[]) => putStepOps(boards, caller, boardId, ops);
    if (request.step !== undefined) return claimNamedStep(boards, caller, boardId, repo, request.step, put);
    const stepId = `step-${randomUUID().slice(0, 8)}`;
    const added = await put([
      { op: 'add', element: { kind: 'box', id: stepId, title: stepTitleOf(request.prompt) || target.title, place: 'plan', step: { status: 'building' } } },
      { op: 'add', element: { kind: 'wire', id: `${stepId}-on`, from: stepId, to: target.boxId } },
    ]);
    if (!added.ok) return cardlessOrRefused(request, `the step card could not be put on the code map: ${added.error}`);
    const release = async () => {
      const removed = await put([{ op: 'remove', id: `${stepId}-on` }, { op: 'remove', id: stepId }]);
      if (!removed.ok) warn(`[branch-wiring] could not remove the step ${stepId}: ${removed.error}`);
    };
    return { ok: true, card: { stepId, release } };
  }

  async function mapBoardOf(repo: BranchRepo): Promise<{ ok: true; boardId: string | null } | { ok: false; error: string }> {
    if (!boards) return { ok: true, boardId: null };
    try {
      return { ok: true, boardId: await mapBoardIdOfRepo(repo.repoDir) };
    } catch (error) {
      return { ok: false, error: `the code map board of ${repo.repoName} could not be found (${errorMessage(error)})` };
    }
  }

  function cardlessOrRefused(request: BranchSpawnRequest, problem: string): ClaimedStepCard {
    if (request.step !== undefined) return { ok: false, error: `${problem}, so the step ${request.step} cannot be claimed; leave step out` };
    warn(`[branch-wiring] the branch starts with no step card: ${problem}`);
    return { ok: true, card: null };
  }

  async function claimNamedStep(port: StepBoards, caller: WhiteboardCaller, boardId: string, repo: BranchRepo, stepId: string, put: (ops: readonly unknown[]) => Promise<PutOutcome>): Promise<ClaimedStepCard> {
    const read = await port.readPlanBoard(caller, boardId);
    if (!read.ok) return { ok: false, error: `the code map board could not be read, so the step ${stepId} cannot be found` };
    const named = read.board.elements.get(stepId);
    if (named?.kind !== 'box' || named.step === null) return { ok: false, error: `${stepId} is not a plan step box on the code map; give the id of a step box, or leave step out to get a new one` };
    const holder = liveBranchesHoldingStep(listSessions(), stepId).find((branch) => branch.path === repo.repoDir);
    if (holder) return { ok: false, error: `${holder.name} already builds the step ${stepId}; send that branch the work, or close it in Studio first` };
    const formerStatus = named.step.status;
    const marked = await put([{ op: 'set', id: stepId, fields: { step: { status: 'building' } } }]);
    if (!marked.ok) return { ok: false, error: `the step ${stepId} could not be marked building: ${marked.error}` };
    const release = async () => {
      const restored = await put([{ op: 'set', id: stepId, fields: { step: { status: formerStatus } } }]);
      if (!restored.ok) warn(`[branch-wiring] could not mark the step ${stepId} ${formerStatus} again: ${restored.error}`);
    };
    return { ok: true, card: { stepId, release } };
  }

  async function placedRepoOf(place: BranchPlace): Promise<PlacedRepo> {
    if ('boxId' in place) {
      const boxRepo = await repoOfBox(place.boxId);
      return boxRepo ? { ok: true, repo: boxRepo, about: { boxId: place.boxId } } : { ok: false, error: 'that box is not on the code map of a Studio repo any more; pick another' };
    }
    const named = namedRepoOf(await listRepos(), place.repo);
    return named.ok ? { ok: true, repo: named.repo, about: { repoPath: place.about } } : named;
  }

  async function spawn(request: BranchSpawnRequest): Promise<BranchSpawnOutcome> {
    const placed = await placedRepoOf(request.place);
    if (!placed.ok) return placed;
    return spawnsByRepoKey.run(placed.repo.repoKey, () => spawnNow(request, placed.repo, placed.about));
  }

  async function spawnNow(request: BranchSpawnRequest, repo: BranchRepo, about: BranchAbout): Promise<BranchSpawnOutcome> {
    const orchestrator = findSession(request.orchestratorId);
    if (!orchestrator) return { ok: false, error: 'That session is gone.' };
    if (!orchestrator.isStudioMain) return { ok: false, error: `${orchestrator.name} is not the Studio Orchestrator, so it starts no branches.` };
    const target = await resolveTarget(repo.repoDir, about);
    if (!target.ok) return target;
    const { repoName } = repo;
    const liveRepoBranches = [...listSessions()].filter((session) => branchParentIdOf(session.parent) === orchestrator.id && session.path === repo.repoDir && !session._destroyed);
    const heldTitle = overlappingBranchTitle(target.title, liveRepoBranches.map((branch) => branch.parent?.box?.title ?? ''));
    const holder = liveRepoBranches.find((branch) => branch.parent?.box?.title === heldTitle);
    if (heldTitle !== null) return { ok: false, error: `${holder?.name ?? 'A live branch'} already works on ${heldTitle} in ${repoName}, which overlaps ${target.title}; send that branch the work, or close it in Studio first.` };
    const claimed = await claimStepCard(orchestrator, repo, target, request);
    if (!claimed.ok) return claimed;
    const stepCard = claimed.card;
    const link: ParentLink = { sessionId: orchestrator.id, box: { id: target.boxId, title: target.title, repoName, stepId: stepCard?.stepId ?? null } };
    const branchAgent = await branchAgentOf(repo.repoKey);
    const created = createProjectSession({
      name: `${repoName} ${target.title.split('/').filter(Boolean).at(-1) ?? target.title}`,
      path: repo.repoDir,
      agent: branchAgent?.agentId ?? orchestrator.agentId,
      dangerouslySkipPermissions: orchestrator.dangerouslySkipPermissions,
      saneYolo: orchestrator.saneYolo,
      accountId: branchAgent ? branchAgent.accountId : orchestrator.accountId,
      requireExistingPath: true,
      runSettings: { parent: link, ...(branchAgent?.setup ? { agentSetup: { ...branchAgent.setup, instructions: '' } } : {}) },
    });
    if (!created.ok) {
      await stepCard?.release();
      return created;
    }
    const branch = findSession(created.project.id);
    if (!branch) {
      await stepCard?.release();
      return { ok: false, error: `The branch session ${created.project.name} did not start.` };
    }
    const queued = branch.queueChatMessage(branchPromptOf(orchestrator.name, repoName, target.title, request.prompt), []);
    if (!queued.ok) return { ok: false, error: queued.error };
    return { ok: true, sessionId: branch.id, name: branch.name, repoName, title: target.title };
  }

  return { spawn };
}

export { createBranchStepCards, createBranchWiring, liveBranchesHoldingStep };
type BranchWiring = ReturnType<typeof createBranchWiring>;

export type { BranchWiring };
