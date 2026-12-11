import crypto from 'node:crypto';
import fs from 'node:fs';
import { branchParentIdOf, ownerIdOf } from '../../shared/parent-link.ts';
import path from 'node:path';
import { SPAWNED_SESSIONS_DEFAULT } from '../../shared/settings-ranges.ts';
import { unsafeLaunchValueOf } from '../../shared/agent-models-core.ts';
import { describeSessionLimits } from '../../session/core/session-routes.ts';
import type { SessionRoleFacts } from '../../session/core/session-routes.ts';
import type { Session } from '../../session/sessions.ts';
import type { AgentAnswerRequest, AgentCheckoutRequest, AgentAttentionReply, AgentAttentionRequest, AgentBoardRow, AgentCloseRequest, AgentCommentsRequest, AgentDoneRequest, AgentEditRequest, AgentLimitsReply, AgentPacksRequest, AgentPushRequest, AgentReadRequest, AgentSendRequest, AgentSettingsRequest, AgentSpawnRequest } from '../../shared/contracts/session.ts';
import { manualPrLink } from '../../session/core/session-pr-links-core.ts';
import { REMOTE_URL_PATTERN, crowdedSpawnNote, describePushLanding, describeUnpushedCloseRefusal, projectMyPrs, projectReviewDetail, projectReviews } from '../core/agent-api-core.ts';
import { parseChannelReadCursor } from '../core/child-channel-core.ts';
import { openComments } from '../review/review-state-core.ts';
import type { AgentRefusalReply, AgentReplyOf } from '../core/agent-api-core.ts';
import { isRecord } from '../../shared/coerce.ts';
import { AGENT_LANE_TAG } from './agent-api-context.ts';
import type { AgentApiRuntime, AgentVerbHandlers } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';
import type { AgentSpawner } from './agent-spawn.ts';
import type { WakeWiring } from '../wakes/wake-wiring.ts';
import type { MemoryStore } from '../memory-store.ts';
import { configuredWorktreeRoot } from '../core/integration-branch-core.ts';
import { RaceSpec } from '../../shared/contracts/race.ts';
import type { AgentArenaRequest } from '../../shared/contracts/race.ts';
import { WargamesMatchSpec } from '../../shared/contracts/wargames.ts';
import type { AgentWargamesRequest } from '../../shared/contracts/wargames.ts';
import { clock } from '../../shared/clock.ts';
import { AGENT_MESSAGE_SENT_EVENT } from '../../shared/contracts/trace.ts';
import type { AgentMessageSignal } from '../../shared/contracts/trace.ts';
import { githubRepoSlugFromRemote, remoteMatchesGithubRepo } from '../github/core/team-review-core.ts';
import { repoParts } from '../../shared/contracts/github-ids.ts';
import { createKeyedSerialQueue } from '../spawn-gate.ts';
import { createPlanRuns } from '../plan-run-wiring.ts';
import { liveBranchesHoldingStep } from '../board-session/branch-wiring.ts';
import type { PlanRunPorts } from '../plan-run-wiring.ts';
import type { WhiteboardAgentRequest } from '../../shared/contracts/whiteboard.ts';
import type { AgentCodemapRequest } from '../../shared/contracts/codemap.ts';
import { COMMAND_ROUTES } from '../../session/core/session-routes.ts';
import { checkCommand } from 'cc-safety-net/api';
import { agentDoneCheckIdOf } from '../../shared/contracts/verification.ts';

const UNUSABLE_DIRECTORY_RULE_ID = 'cwd.requested-unusable';
const AGENT_REPLY_WAIT_LIMIT_MS = 45_000;
const STILL_RUNNING_TICKET_KEEP_MS = 10 * 60_000;
const UNKNOWN_TICKET_ERROR = 'that ticket is unknown here: it belongs to another call, or its work finished over 10 minutes ago; call again without a ticket to start anew';
const CHECKOUT_DEADLINE_MS = 240_000;
const CLONE_BY_HAND_HINT = 'clone it by hand, then run glimmervoid checkout <absolute path>';

type CheckoutTarget =
  | { kind: 'local'; repo: string }
  | { kind: 'github'; slug: string; name: string; cloneUrl: string }
  | { kind: 'unsupported' };

type CheckoutResolution = { ok: true; repoPath: string } | { ok: false; error: string };

function githubCheckoutTarget(slug: string, cloneUrl: string): CheckoutTarget {
  return { kind: 'github', slug, name: slug.split('/')[1] ?? slug, cloneUrl };
}

function parseCheckoutTarget(repo: string): CheckoutTarget {
  if (path.isAbsolute(repo)) return { kind: 'local', repo };
  const slugFromUrl = githubRepoSlugFromRemote(repo);
  if (slugFromUrl) return githubCheckoutTarget(slugFromUrl, repo.trim());
  if (REMOTE_URL_PATTERN.test(repo)) return { kind: 'unsupported' };
  if (repoParts(repo)) return githubCheckoutTarget(repo, `https://github.com/${repo}.git`);
  return { kind: 'local', repo };
}

function pathExists(candidatePath: string): Promise<boolean> {
  return fs.promises.stat(candidatePath).then(() => true, () => false);
}

async function isGitRepositoryFolder(folder: string): Promise<boolean> {
  if (await pathExists(path.join(folder, '.git'))) return true;
  const bareLayout = await Promise.all(['HEAD', 'objects', 'refs'].map((entry) => pathExists(path.join(folder, entry))));
  return bareLayout.every(Boolean);
}

function whiteboardCallerOf(session: Session) {
  return { id: session.id, name: session.name, project: session.path, cwd: session.effectiveCwd() };
}

function needingSessionOf(session: Session): { id: string; project: string; cwd: string } {
  return { id: session.id, project: session.path, cwd: session.effectiveCwd() };
}

function repoRelativePath(rootDir: string, target: string): string {
  if (!path.isAbsolute(target)) return target;
  const relativePath = path.relative(rootDir, target);
  return relativePath.startsWith('..') || path.isAbsolute(relativePath) ? target : relativePath.split(path.sep).join('/');
}

const STUDIO_CODEMAP_SUBS: readonly AgentCodemapRequest['sub'][] = ['map', 'where', 'impact', 'overlay'];

function repoRelativeCodemapRequest(rootDir: string, request: AgentCodemapRequest): AgentCodemapRequest {
  if (request.sub === 'where') return { ...request, target: repoRelativePath(rootDir, request.target) };
  if (request.sub === 'impact') return { ...request, paths: request.paths.map((target) => repoRelativePath(rootDir, target)) };
  return request;
}

type WaitedOutcome<T> = { kind: 'finished'; value: T } | { kind: 'still-running'; ticket: string } | { kind: 'unknown-ticket' };
type SettledCall<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; error: unknown };
type RunStart = 'joins-a-running-run' | 'always-starts';

interface WaitedRun {
  key: string;
  call: Promise<SettledCall<unknown>>;
  phase: 'running' | 'settled';
}

function createWaitedCalls(waitLimitMs: number, ticketKeepMs: number) {
  const runsByKey = new Map<string, WaitedRun>();
  const runsByTicket = new Map<string, WaitedRun>();

  function forgetTicketLater(ticket: string): void {
    setTimeout(() => runsByTicket.delete(ticket), ticketKeepMs).unref();
  }

  function startRun(key: string, start: () => Promise<unknown>): WaitedRun {
    const run: WaitedRun = {
      key,
      call: start().then((value): SettledCall<unknown> => ({ status: 'fulfilled', value }), (error: unknown): SettledCall<unknown> => ({ status: 'rejected', error })),
      phase: 'running',
    };
    runsByKey.set(key, run);
    void run.call.then(() => {
      run.phase = 'settled';
      if (runsByKey.get(key) === run) runsByKey.delete(key);
      for (const [ticket, ticketRun] of runsByTicket) if (ticketRun === run) forgetTicketLater(ticket);
    });
    return run;
  }

  async function waitFor<T>(run: WaitedRun, ticket: string = crypto.randomUUID()): Promise<WaitedOutcome<T>> {
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const waitLimit = new Promise<null>((resolve) => { waitTimer = setTimeout(() => resolve(null), waitLimitMs); });
    const settled = await Promise.race([run.call, waitLimit]).finally(() => clearTimeout(waitTimer));
    if (settled === null) {
      runsByTicket.set(ticket, run);
      if (run.phase === 'settled') forgetTicketLater(ticket);
      return { kind: 'still-running', ticket };
    }
    if (settled.status === 'rejected') throw settled.error;
    return { kind: 'finished', value: settled.value as T };
  }

  async function run<T>(key: string, ticket: string | undefined, runStart: RunStart, start: () => Promise<T>): Promise<WaitedOutcome<T>> {
    const runningRun = runStart === 'joins-a-running-run' ? runsByKey.get(key) : undefined;
    if (ticket === undefined) return waitFor<T>(runningRun ?? startRun(key, start));
    const ticketRun = runsByTicket.get(ticket);
    if (ticketRun === undefined || ticketRun.key !== key) return { kind: 'unknown-ticket' };
    return waitFor<T>(ticketRun, ticket);
  }

  return { run };
}

function createAgentVerbHandlers(runtime: AgentApiRuntime, channels: ChildChannels, { spawn, describeMemoryShortfall }: AgentSpawner, wakes: WakeWiring, memory: MemoryStore) {
  const { config, agentSessions, listAllSessions, listBoardSessions, sessionDocs, operatorState, whiteboards, lookupWhy, channelsByChildId, childIdsToDiscard, secrets, races, startRace, wargames: wargamesRunner, startWargames, startBranch, reviewComments, repoClones, readBudgetHoldReason, fileClaims, sessionPreviews, sessionDisplays, verification, codemap, boardAsks } = runtime;
  const clonesByFolder = createKeyedSerialQueue();
  const waitedCalls = createWaitedCalls(AGENT_REPLY_WAIT_LIMIT_MS, STILL_RUNNING_TICKET_KEEP_MS);
  const branchSpawns = createKeyedSerialQueue();
  const planRuns = createPlanRuns({ warn: (message) => runtime.logger?.warn(message) });
  const { noteEndCause, post, drain, drainAtCursor, ownedChannels, findChildOf, findSiblingOf, liveSessionOf, tellParent } = channels;

  function roleFactsOf(session: Session): SessionRoleFacts {
    const raceProject = config.projects.find((project) => (project.id === session.id || project.id === ownerIdOf(session.parent)) && project.raceId !== undefined);
    return {
      isEphemeral: session.ephemeral,
      isSpawnedChild: agentSessions.has(session.id) && session.id.startsWith(`${AGENT_LANE_TAG}-`),
      hasOwnWorktree: session.hasOwnWorktree,
      isRaceContestant: raceProject !== undefined,
      isDoneMeansOff: raceProject?.isDoneMeansOff === true,
      isStudioSession: session.isStudioMain || branchParentIdOf(session.parent) !== null,
    };
  }

  function attention(session: Session, request: AgentAttentionRequest): AgentReplyOf<'attention'> {
    const reply: AgentAttentionReply = session.raiseAttention('agent', request.note);
    return { status: reply.ok ? 200 : 429, body: reply };
  }

  function liveSessionRows(): AgentBoardRow[] {
    return listBoardSessions().map((session) => ({
      id: session.id,
      name: session.name,
      agent: session.agentId,
      state: session.state,
      ephemeral: session.ephemeral,
    }));
  }

  function limits(session: Session): AgentLimitsReply {
    return { ok: true, ...describeSessionLimits(roleFactsOf(session)) };
  }

  async function push(session: Session, { ticket }: AgentPushRequest): Promise<AgentReplyOf<'push'>> {
    const landing = await waitedCalls.run(`push:${session.id}`, ticket, 'always-starts', () => session.mergeAndContinue({ force: true }));
    if (landing.kind === 'unknown-ticket') return refusal(410, UNKNOWN_TICKET_ERROR);
    if (landing.kind === 'still-running') return { status: 200, body: { ok: true, finished: false, ticket: landing.ticket, note: 'the push is still landing; call push again with this ticket to get its outcome' } };
    return describePushLanding(landing.value);
  }

  function refusal(status: number, error: string): AgentRefusalReply {
    return { status, body: { ok: false, error } };
  }

  async function review(pullRequestKey: string): Promise<AgentReplyOf<'review'>> {
    if (!operatorState) return refusal(503, 'team review is not available in this Glimmervoid');
    const separatorIndex = pullRequestKey.lastIndexOf('#');
    const outcome = await operatorState.requestReview({ repo: pullRequestKey.slice(0, separatorIndex), number: Number(pullRequestKey.slice(separatorIndex + 1)) });
    if (!outcome.ok) return refusal(409, outcome.error);
    return { status: 200, body: { ...outcome, note: 'the review lands as a draft in the Reviews tab, and only the operator can post it' } };
  }

  function reviews(pullRequestKey: string | null): AgentReplyOf<'reviews'> {
    if (!operatorState) return githubLanesUnavailable();
    const status = operatorState.teamReviewStatus();
    if (pullRequestKey === null) return { status: 200, body: projectReviews(status) };
    const detail = projectReviewDetail(status, pullRequestKey);
    if (!detail) return refusal(404, `${pullRequestKey} is not in the Reviews tab, so queue one with review action review for pr ${pullRequestKey}`);
    return { status: 200, body: detail };
  }

  function linkPr(session: Session, pullRequestKey: string): AgentReplyOf<'link-pr'> {
    const link = manualPrLink(pullRequestKey, operatorState?.myPrsStatus()?.prs ?? [], clock.nowMs());
    if (!link) return refusal(400, `not a GitHub pull request: ${pullRequestKey}`);
    session.linkPrManually(link);
    return { status: 200, body: { ok: true, key: `${link.repo}#${link.number}`, url: link.url } };
  }

  function settings(request: AgentSettingsRequest): AgentReplyOf<'settings'> {
    if (!operatorState) return refusal(503, 'settings are not available in this Glimmervoid');
    const reply = operatorState.readSettings(request);
    return { status: reply.ok ? 200 : 400, body: reply };
  }

  async function packs(session: Session, request: AgentPacksRequest): Promise<AgentReplyOf<'packs'>> {
    if (!operatorState) return refusal(503, 'packs are not available in this Glimmervoid');
    const packPath = request.path === undefined ? undefined : path.resolve(session.effectiveCwd(), request.path);
    if (request.command === 'preview' && packPath !== undefined) return previewPack(session, packPath);
    const packsRequest = { ...request, ...(packPath === undefined ? {} : { path: packPath }) };
    const isSourceChange = request.command === 'add' || request.command === 'update';
    if (isSourceChange) {
      const changed = await waitedCalls.run(`packs:${request.command}:${request.url ?? ''}`, request.ticket, 'joins-a-running-run', () => operatorState.readPacks(packsRequest));
      if (changed.kind === 'unknown-ticket') return refusal(410, UNKNOWN_TICKET_ERROR);
      if (changed.kind === 'still-running') return { status: 200, body: { ok: true, finished: false, ticket: changed.ticket, note: `packs ${request.command} is still fetching; call packs ${request.command} again with ${request.url === undefined ? 'no url' : `url ${request.url}`} and this ticket to get its outcome` } };
      return { status: 200, body: { ok: true, ...changed.value } };
    }
    const reply = await operatorState.readPacks(packsRequest);
    if (request.command !== 'request-approval') return { status: 200, body: { ok: true, ...reply } };
    if (reply.hasProblem) return refusal(409, reply.text);
    const raised = session.raiseAttention('agent', reply.text);
    if (!raised.ok) return refusal(429, raised.error);
    return { status: 200, body: { ok: true, text: `Asked the operator to approve it in the Packs tab: ${reply.text}`, hasProblem: false } };
  }

  async function previewPack(session: Session, packPath: string): Promise<AgentReplyOf<'packs'>> {
    if (!operatorState || !whiteboards) return refusal(503, 'pack previews are not available in this Glimmervoid');
    const check = await operatorState.readPacks({ command: 'check', path: packPath });
    const page = await operatorState.previewPackPage(packPath);
    if (!page.ok) return refusal(409, `${check.text}\n\nNo preview: ${page.error}`);
    const shown = await whiteboards.handleAgent(whiteboardCallerOf(session), { sub: 'show', path: page.pagePath, caption: 'Pack preview with sample data' });
    if (!shown.body.ok) return refusal(shown.status, `${check.text}\n\nThe preview is served at ${page.url}, but the board card was not placed: ${shown.body.error}`);
    const note = 'note' in shown.body && typeof shown.body.note === 'string' ? shown.body.note : 'showed the preview on this session board';
    return { status: 200, body: { ok: true, text: `${check.text}\n\nPreview: ${note}. Glimmervoid serves it at ${page.url} and re-reads the pack folder on each reload; panel actions only say what they would send.`, hasProblem: check.hasProblem } };
  }

  async function comments(session: Session, request: AgentCommentsRequest): Promise<AgentReplyOf<'comments'>> {
    if (!reviewComments) return refusal(503, 'review comments are not available in this Glimmervoid');
    if (request.command === 'list') {
      const state = await reviewComments.read(session.id);
      if (!state) return refusal(503, 'the saved review for this session could not be read');
      const rows = openComments(state).map(({ id, path, line, side, text }) => ({ id, path, line, side, text }));
      return { status: 200, body: { ok: true, comments: rows } };
    }
    const commentId = request.commentId ?? '';
    const outcome = request.command === 'reply'
      ? await reviewComments.reply(session.id, commentId, request.text ?? '')
      : await reviewComments.resolve(session.id, commentId, 'agent');
    return outcome.ok ? { status: 200, body: { ok: true } } : refusal(409, outcome.error);
  }

  async function why(session: Session, target: string): Promise<AgentReplyOf<'why'>> {
    if (!lookupWhy) return refusal(503, 'why is not available in this Glimmervoid');
    const lookup = await lookupWhy({ target, cwd: session.effectiveCwd() });
    if (!lookup.ok) return refusal(lookup.status, lookup.error);
    return { status: 200, body: { ok: true, text: lookup.text } };
  }

  async function edit(session: Session, request: AgentEditRequest): Promise<AgentReplyOf<'edit'>> {
    const reply = await sessionDocs.surface(session, request);
    if (!reply.ok) return { status: 400, body: reply };
    return { status: 200, body: { ok: true, path: reply.doc.path, name: reply.doc.name } };
  }

  function done(session: Session, request: AgentDoneRequest): AgentReplyOf<'done'> {
    const commandDirectory = session.worktreeDir ?? session.path;
    for (const line of request.lines) {
      const screened = checkCommand({ command: line.command, cwd: commandDirectory });
      if (screened.kind === 'deny' && screened.ruleId === UNUSABLE_DIRECTORY_RULE_ID) return refusal(409, `This session's folder ${commandDirectory} cannot be used, so no done line can be checked: ${screened.reason}`);
      if (screened.kind === 'deny') return refusal(400, `Sane YOLO refused the command for "${line.text}" (${line.command}): ${screened.reason} Give a command that only checks the line.`);
    }
    session.setAgentDoneLines(request.lines);
    const lineCount = request.lines.length;
    if (!session.hasOwnWorktree) return { status: 200, body: { ok: true, note: `Saved ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}. This session has no worktree of its own, so no command runs as a check.` } };
    const checkNote = lineCount === 1 ? "line's command runs as a check" : "lines' commands run as checks";
    return { status: 200, body: { ok: true, note: `${lineCount} ${checkNote}, listed under Checks on the Changes page. Run session check (glimmervoid check) before you end a turn: it runs ${lineCount === 1 ? 'its command' : 'their commands'} and the repo checks and returns each result.` } };
  }

  async function check(session: Session): Promise<AgentReplyOf<'check'>> {
    if (!verification) return refusal(503, 'checks are not available in this Glimmervoid');
    const outcome = await verification.checkNow(session.id, AGENT_REPLY_WAIT_LIMIT_MS);
    if (!outcome.ok) return refusal(409, outcome.reason);
    if (outcome.run === null) return { status: 200, body: { ok: true, finished: false, passed: false, lines: [], note: 'the checks are still running; call check again to wait for them' } };
    const textByCheckId = new Map(session.agentDoneLines.map((line, index) => [agentDoneCheckIdOf(index), line.text]));
    const lines = outcome.run.checks.map((outcomeOfCheck) => ({ line: textByCheckId.get(outcomeOfCheck.id) ?? outcomeOfCheck.id, command: outcomeOfCheck.command, status: outcomeOfCheck.status, output: outcomeOfCheck.status === 'pass' ? '' : outcomeOfCheck.outputTail }));
    return { status: 200, body: { ok: true, finished: true, passed: lines.every((line) => line.status === 'pass'), lines } };
  }

  function planRunPortsOf(session: Session, boards: NonNullable<typeof whiteboards>): PlanRunPorts {
    const caller = whiteboardCallerOf(session);
    return {
      readPlanBoard: (boardRef) => boards.readPlanBoard(caller, boardRef),
      setStepStatus: async (boardId, stepId, status) => {
        const reply = await boards.putWithoutReadCheck(caller, boardId, [{ op: 'set', id: stepId, fields: { step: { status } } }]);
        if (!reply.body.ok) throw new Error(`could not mark ${stepId} ${status}: ${reply.body.error}`);
      },
      spawnStep: async (name, prompt, startDeadlineMs) => {
        const outcome = await spawn(session, { prompt, name }, startDeadlineMs);
        if (!outcome.ok) return { ok: false, error: outcome.error };
        return {
          ok: true,
          childId: outcome.sessionId,
          childName: outcome.name,
          onLanded: (listener) => { agentSessions.get(outcome.sessionId)?.once('commits-landed', listener); },
          onEnded: (listener) => {
            const child = agentSessions.get(outcome.sessionId);
            if (!child) {
              queueMicrotask(listener);
              return;
            }
            child.once('teardown', listener);
          },
        };
      },
      isLive: (sessionId) => agentSessions.has(sessionId),
      isStepHeldByBranch: async (boardId, stepId) => {
        for (const branch of liveBranchesHoldingStep(listAllSessions(), stepId)) {
          if (await codemap?.mapBoardIdOfRepo(branch.path).catch(() => null) === boardId) return true;
        }
        return false;
      },
      tellRunner: (childId, text) => {
        if (tellParent(childId, text)) return;
        runtime.logger?.warn(`[plan run] ${text}`);
        if (!session._destroyed) session.raiseAttention('agent', text);
      },
    };
  }

  function askReply(session: Session, request: Extract<WhiteboardAgentRequest, { sub: 'ask' }>): Promise<AgentReplyOf<'whiteboard'>> | AgentReplyOf<'whiteboard'> {
    if (!roleFactsOf(session).isStudioSession) return refusal(403, 'whiteboard ask puts a question on the code map, which belongs to Studio, and this session is not a Studio session: ask the operator in chat, or raise it with attention');
    if (!boardAsks) return refusal(503, 'board asks are not available in this Glimmervoid');
    return boardAsks.ask(session, request);
  }

  function whiteboard(session: Session, request: WhiteboardAgentRequest): Promise<AgentReplyOf<'whiteboard'>> | AgentReplyOf<'whiteboard'> {
    if (!whiteboards) return refusal(503, 'whiteboards are not available in this Glimmervoid');
    if (request.sub === 'ask') return askReply(session, request);
    if (request.sub !== 'run') return whiteboards.handleAgent(whiteboardCallerOf(session), request);
    const spawnVerdict = COMMAND_ROUTES.spawn(roleFactsOf(session));
    if (!spawnVerdict.answers) return refusal(403, `whiteboard run spawns a session per ready step, and ${spawnVerdict.reason}`);
    return planRuns.run(request.board, planRunPortsOf(session, whiteboards));
  }

  async function spawnReply(session: Session, request: AgentSpawnRequest): Promise<AgentReplyOf<'spawn'>> {
    if (session.isStudioMain && request.account !== undefined) return refusal(400, "account picks a spawned session's account, and a Studio branch runs on its repo's agent account or the Orchestrator's: drop account");
    if (session.isStudioMain) return branchSpawnReply(session, request);
    if (branchParentIdOf(session.parent) !== null) return refusal(403, 'a Studio branch starts no sessions: tell the Orchestrator what is needed with session send, and it starts the branch');
    if (request.repo !== undefined || request.about !== undefined || request.step !== undefined) return refusal(400, 'repo, about and step place a Studio branch, and only the Studio Orchestrator starts those: drop repo, about and step');
    const outcome = await spawn(session, request);
    if (!outcome.ok) return { status: outcome.status, body: { ok: false, error: outcome.error } };
    const note = `this session owns ${outcome.name} until the task is done: glimmervoid read ${outcome.sessionId} reads its messages, glimmervoid send ${outcome.sessionId} <text> steers it, and glimmervoid close ${outcome.sessionId} ends it and discards its worktree, refusing while it holds work that is not on the integration branch unless you add --discard`;
    const advice = crowdedSpawnNote(session.agentSpawnBudget().liveChildren, config.spawnedSessionsMax ?? SPAWNED_SESSIONS_DEFAULT, 'spawned sessions');
    return { status: 200, body: { ok: true, sessionId: outcome.sessionId, name: outcome.name, note, ...(advice ? { advice } : {}) } };
  }

  async function branchSpawnReply(orchestrator: Session, request: AgentSpawnRequest): Promise<AgentReplyOf<'spawn'>> {
    if (!request.repo || !request.about) return refusal(400, 'the Orchestrator starts a branch in one repo and box: give repo (a key or name from codemap map) and about (a folder, module or file path in that repo, or repo root)');
    if (!startBranch) return refusal(503, 'Studio branches are not available in this Glimmervoid');
    const place = { repo: request.repo, about: request.about };
    return branchSpawns.run(orchestrator.id, () => gatedBranchSpawnReply(startBranch, orchestrator, place, request.prompt, request.step));
  }

  async function gatedBranchSpawnReply(start: NonNullable<typeof startBranch>, orchestrator: Session, place: { repo: string; about: string }, prompt: string, step: string | undefined): Promise<AgentReplyOf<'spawn'>> {
    const holdReason = await readBudgetHoldReason();
    if (holdReason !== null) return refusal(429, `no new sessions: ${holdReason}`);
    const liveBranchCount = listAllSessions().filter((candidate) => branchParentIdOf(candidate.parent) === orchestrator.id && !candidate._destroyed).length;
    const memoryShortfall = await describeMemoryShortfall();
    if (memoryShortfall) return refusal(503, memoryShortfall);
    const outcome = await start({ orchestratorId: orchestrator.id, place, prompt, ...(step === undefined ? {} : { step }) });
    if (!outcome.ok) return refusal(409, outcome.error);
    const note = `${outcome.name} works in ${outcome.repoName} on ${outcome.title}, on a worktree cut from that repo's integration branch: session read ${outcome.sessionId} reads its messages and session send ${outcome.sessionId} <text> steers it. It lands nothing until you tell it to, and its session closes once its work has landed`;
    const advice = crowdedSpawnNote(liveBranchCount + 1, config.spawnedSessionsMax ?? SPAWNED_SESSIONS_DEFAULT, 'branches');
    return { status: 200, body: { ok: true, sessionId: outcome.sessionId, name: outcome.name, note, ...(advice ? { advice } : {}) } };
  }

  async function studioCodemapReply(studioCodemap: NonNullable<typeof codemap>, request: AgentCodemapRequest): Promise<AgentReplyOf<'codemap'>> {
    if (!STUDIO_CODEMAP_SUBS.includes(request.sub)) return refusal(400, `codemap ${request.sub} acts on one repo's checkout, and the Orchestrator has none: start a branch in that repo to run it`);
    const listedRepos = await studioCodemap.listedRepos();
    if (listedRepos.length === 0) return refusal(404, 'Studio has no repo yet; the operator adds one by opening it in Studio');
    const answers = await Promise.all(listedRepos.map(async (listed) => {
      const outcome = await studioCodemap.handle({ repoDir: listed.repoDir }, request);
      return { heading: `Repo ${listed.repoName} (key ${listed.repoKey}) at ${listed.repoDir}`, outcome };
    }));
    const answered = answers.flatMap(({ heading, outcome }) => (outcome.ok ? [{ heading, reply: outcome.reply }] : []));
    const firstAnswered = answered[0];
    if (!firstAnswered) return refusal(answers[0]?.outcome.ok === false ? answers[0].outcome.status : 404, answers.map(({ heading, outcome }) => `${heading}: ${outcome.ok ? '' : outcome.error}`).join('\n'));
    const shownAnswers = request.sub === 'map' ? answers : answers.filter(({ outcome }) => outcome.ok);
    const text = shownAnswers.map(({ heading, outcome }) => `${heading}\n${outcome.ok ? outcome.reply.text : outcome.error}`).join('\n\n');
    return { status: 200, body: { ...firstAnswered.reply, text } };
  }

  function sendToSibling(session: Session, target: string, text: string): AgentReplyOf<'send'> {
    if (!text) return refusal(400, 'send needs text, for example glimmervoid send --to <sibling> I am editing server/api.ts');
    const sibling = findSiblingOf(session, target);
    if (!sibling.ok) return refusal(404, sibling.error);
    if (!agentSessions.has(sibling.channel.childId)) return refusal(409, `${sibling.channel.childName} has ended, so nothing was sent`);
    post(sibling.channel.childId, 'toChild', { author: 'sibling', text: `${session.name} (${session.id}): ${text}`, at: clock.nowMs(), wakes: true });
    noteAgentMessage(session, sibling.channel.childId, 'toSibling');
    return { status: 200, body: { ok: true } };
  }

  function send(session: Session, { words, to }: AgentSendRequest): AgentReplyOf<'send'> {
    if (to !== undefined) return sendToSibling(session, to, words.join(' ').trim());
    const [target = ''] = words;
    if (!channelsByChildId.has(session.id) || findChildOf(session, target).ok) return sendToChild(session, words);
    post(session.id, 'toParent', { author: 'child', text: words.join(' '), at: clock.nowMs(), wakes: true });
    const parentId = channelsByChildId.get(session.id)?.parentId;
    if (parentId) noteAgentMessage(session, parentId, 'toParent');
    return { status: 200, body: { ok: true } };
  }

  function sendToChild(session: Session, words: readonly string[]): AgentReplyOf<'send'> {
    const at = clock.nowMs();
    const [target = '', ...textWords] = words;
    const text = textWords.join(' ').trim();
    if (!text) return refusal(400, 'send needs the spawned session and the text, for example glimmervoid send <child> fix the failing test');
    const owned = findChildOf(session, target);
    if (!owned.ok) return refusal(404, owned.error);
    if (!liveSessionOf(owned.channel.childId)) return refusal(409, `${owned.channel.childName} has ended, so nothing was sent`);
    post(owned.channel.childId, 'toChild', { author: 'parent', text, at, wakes: true });
    noteAgentMessage(session, owned.channel.childId, 'toChild');
    return { status: 200, body: { ok: true } };
  }

  function noteAgentMessage(sender: Session, toSessionId: string, direction: AgentMessageSignal['direction']): void {
    const signal: AgentMessageSignal = { toSessionId, direction, ts: clock.nowMs() };
    sender.emit(AGENT_MESSAGE_SENT_EVENT, signal);
  }

  const INVALID_READ_CURSOR_ERROR = 'read cursor does not match an active page on a channel this session may read';

  function readByCursor(session: Session, rawCursor: string, child: string | undefined): AgentReplyOf<'read'> {
    const parsed = parseChannelReadCursor(rawCursor);
    if (!parsed) return refusal(400, 'cursor must be the nextCursor a previous read returned');
    if (parsed.side === 'toChild') {
      if (child !== undefined || session.id !== parsed.childId) return refusal(404, INVALID_READ_CURSOR_ERROR);
      const page = drainAtCursor(session.id, 'toChild', parsed);
      if (!page) return refusal(404, INVALID_READ_CURSOR_ERROR);
      return { status: 200, body: { ok: true, channels: [page] } };
    }
    if (child !== undefined) {
      const owned = findChildOf(session, child);
      if (!owned.ok || owned.channel.childId !== parsed.childId) return refusal(404, INVALID_READ_CURSOR_ERROR);
    }
    const ownedChannel = ownedChannels(session).find((candidate) => candidate.childId === parsed.childId);
    if (!ownedChannel) return refusal(404, INVALID_READ_CURSOR_ERROR);
    const page = drainAtCursor(parsed.childId, 'toParent', parsed);
    if (!page) return refusal(404, INVALID_READ_CURSOR_ERROR);
    return { status: 200, body: { ok: true, channels: [page] } };
  }

  function read(session: Session, { child, cursor }: AgentReadRequest): AgentReplyOf<'read'> {
    if (cursor !== undefined) return readByCursor(session, cursor, child);
    if (child === undefined) {
      const fromParent = channelsByChildId.has(session.id) ? drain(session.id, 'toChild') : null;
      const fromChildren = ownedChannels(session).flatMap((channel) => drain(channel.childId, 'toParent') ?? []);
      return { status: 200, body: { ok: true, channels: [...(fromParent ? [fromParent] : []), ...fromChildren] } };
    }
    const owned = findChildOf(session, child);
    if (!owned.ok) return refusal(404, owned.error);
    const fromChild = drain(owned.channel.childId, 'toParent');
    return { status: 200, body: { ok: true, channels: fromChild ? [fromChild] : [] } };
  }

  function answer(session: Session, request: AgentAnswerRequest): AgentReplyOf<'answer'> {
    const owned = findChildOf(session, request.child);
    if (!owned.ok) return refusal(404, owned.error);
    const child = liveSessionOf(owned.channel.childId);
    if (!child) return refusal(409, `${owned.channel.childName} has already ended`);
    const approval = child._conversationApproval;
    if (approval?.kind !== 'question') return refusal(409, `${owned.channel.childName} has no held question`);
    if (approval.requestId !== request.ask) return refusal(409, `${owned.channel.childName} no longer holds ask ${request.ask}; read again for the question it holds now`);
    if ('toOperator' in request) {
      if (typeof approval.requestId !== 'string' || !child.releaseQuestionHold(approval.requestId)) return refusal(409, 'the question is no longer held');
      return { status: 200, body: { ok: true } };
    }
    if (approval.isSummaryTruncated) return refusal(409, `${owned.channel.childName}'s question is too large to answer here; pass it to the operator with session answer, child ${request.child}, ask ${request.ask} and toOperator set`);
    if (!child.answerConversationApproval(approval.requestId, request.answers)) {
      const expectedQuestions = (approval.questions ?? []).map((question) => question.question);
      return refusal(409, `answers must match the expected question texts: ${JSON.stringify(expectedQuestions)}`);
    }
    return { status: 200, body: { ok: true } };
  }

  async function close(session: Session, { child, discard = false }: AgentCloseRequest): Promise<AgentReplyOf<'close'>> {
    const owned = findChildOf(session, child);
    if (!owned.ok) return refusal(404, owned.error);
    if (owned.channel.kind === 'branch') return refusal(409, `${owned.channel.childName} is a Studio branch; its commits come back to this session when it goes idle, and the operator closes it in Studio`);
    const childSession = agentSessions.get(owned.channel.childId);
    const alreadyEnded = refusal(409, `${owned.channel.childName} has already ended`);
    if (!childSession) return alreadyEnded;
    const worktree = childSession.getWorktreeCarry();
    if (!discard && worktree && await childSession.hasUnmergedWork()) {
      return refusal(409, describeUnpushedCloseRefusal(owned.channel.childName, owned.channel.childId, worktree));
    }
    if (agentSessions.get(owned.channel.childId) !== childSession) return alreadyEnded;
    if (discard) childIdsToDiscard.add(childSession.id);
    noteEndCause(childSession.id, 'parent-closed');
    childSession.destroy();
    return { status: 200, body: { ok: true, closed: owned.channel.childId } };
  }

  async function resolveLocalCheckoutRepo(repo: string): Promise<CheckoutResolution> {
    const configuredPaths = path.isAbsolute(repo)
      ? [repo]
      : config.projects.filter((project) => project.name === repo || path.basename(project.path || '') === repo).map((project) => project.path || '');
    for (const candidatePath of configuredPaths) {
      if (await isGitRepositoryFolder(candidatePath)) return { ok: true, repoPath: path.resolve(candidatePath) };
    }
    if (path.isAbsolute(repo)) return { ok: false, error: `${repo} is not a git repository` };
    return { ok: false, error: `no configured project is named ${repo}; pass a project name, an absolute path to a git repository, or a GitHub owner/repo` };
  }

  async function claimRepoRootFolder(folder: string, slug: string, clones: NonNullable<typeof repoClones>): Promise<CheckoutResolution> {
    if (!(await isGitRepositoryFolder(folder))) return { ok: false, error: `${folder} exists but is not a git repository, so ${slug} cannot be cloned there; move it, or ${CLONE_BY_HAND_HINT}` };
    const originUrl = await clones.originUrl({ projectPath: folder });
    if (originUrl !== null && remoteMatchesGithubRepo(originUrl, slug)) return { ok: true, repoPath: folder };
    return { ok: false, error: `${folder} holds ${originUrl ?? 'a repository with no origin'}, not ${slug}; move it, or ${CLONE_BY_HAND_HINT}` };
  }

  async function findOrCloneInRepoRoots(target: Extract<CheckoutTarget, { kind: 'github' }>, repoRoots: string[], cloneFolder: string, deadlineMs: number, clones: NonNullable<typeof repoClones>): Promise<CheckoutResolution> {
    for (const root of repoRoots) {
      const folder = path.join(root, target.name);
      if (await pathExists(folder)) return claimRepoRootFolder(folder, target.slug, clones);
    }
    const remainingMs = deadlineMs - clock.nowMs();
    if (remainingMs <= 0) return { ok: false, error: `another checkout of ${target.slug} used up this request's time and its clone failed; try again, or ${CLONE_BY_HAND_HINT}` };
    const cloned = await clones.cloneRepository({ url: target.cloneUrl, targetPath: cloneFolder, timeoutMs: remainingMs });
    if (!cloned.ok) return { ok: false, error: `cloning ${target.cloneUrl} into ${cloneFolder} failed: ${cloned.error}; ${CLONE_BY_HAND_HINT}` };
    return { ok: true, repoPath: cloneFolder };
  }

  async function resolveGithubCheckoutRepo(target: Extract<CheckoutTarget, { kind: 'github' }>): Promise<CheckoutResolution> {
    if (!repoClones) return { ok: false, error: `this Glimmervoid cannot clone repositories; ${CLONE_BY_HAND_HINT}` };
    const deadlineMs = clock.nowMs() + CHECKOUT_DEADLINE_MS;
    const projectPaths = config.projects.map((project) => project.path || '').filter((projectPath) => projectPath !== '');
    for (const projectPath of projectPaths) {
      if (!(await isGitRepositoryFolder(projectPath))) continue;
      const originUrl = await repoClones.originUrl({ projectPath });
      if (originUrl !== null && remoteMatchesGithubRepo(originUrl, target.slug)) return { ok: true, repoPath: path.resolve(projectPath) };
    }
    const repoRoots = (config.repoRoots ?? []).map((root) => path.resolve(root));
    if (repoRoots.length === 0) return { ok: false, error: `${target.slug} is not on this machine and no repo root is set to clone it into; add a folder to repoRoots in Settings, or ${CLONE_BY_HAND_HINT}` };
    const cloneFolder = path.join(repoRoots[0] ?? '', target.name);
    return clonesByFolder.run(cloneFolder.toLowerCase(), () => findOrCloneInRepoRoots(target, repoRoots, cloneFolder, deadlineMs, repoClones));
  }

  function resolveCheckoutRepo(repo: string): Promise<CheckoutResolution> {
    const target = parseCheckoutTarget(repo);
    if (target.kind === 'unsupported') return Promise.resolve({ ok: false, error: `checkout clones GitHub repositories only; ${CLONE_BY_HAND_HINT}` });
    if (target.kind === 'github') return resolveGithubCheckoutRepo(target);
    return resolveLocalCheckoutRepo(target.repo);
  }

  async function checkout(session: Session, { repo, ticket }: AgentCheckoutRequest): Promise<AgentReplyOf<'checkout'>> {
    const checkedOut = await waitedCalls.run(`checkout:${session.id}:${repo}`, ticket, 'joins-a-running-run', () => checkoutNow(session, repo));
    if (checkedOut.kind === 'unknown-ticket') return refusal(410, UNKNOWN_TICKET_ERROR);
    if (checkedOut.kind === 'still-running') return { status: 200, body: { ok: true, finished: false, ticket: checkedOut.ticket, note: `the checkout of ${repo} is still cloning; call checkout again with this ticket to get its outcome` } };
    return checkedOut.value;
  }

  async function checkoutNow(session: Session, repo: string): Promise<AgentReplyOf<'checkout'>> {
    const resolved = await resolveCheckoutRepo(repo);
    if (!resolved.ok) return refusal(404, resolved.error);
    const checkoutRoot = configuredWorktreeRoot(config, resolved.repoPath);
    const added = await session.addCheckout({ repoPath: resolved.repoPath, checkoutRoot });
    if (!added.ok) return refusal(409, added.error);
    return { status: 200, body: added };
  }

  let isAgentRaceStarting = false;

  function hasContestantOutsideOperatorHome(spec: Record<string, unknown>): boolean {
    if (!Array.isArray(spec.contestants)) return false;
    return spec.contestants.some((contestant) => isRecord(contestant) && contestant.home !== undefined && contestant.home !== 'operator');
  }

  function unsafeLaunchArgumentOf(candidateSpec: Record<string, unknown>): string | null {
    const parsed = RaceSpec.safeParse(candidateSpec);
    if (!parsed.success) return null;
    return unsafeLaunchValueOf([...parsed.data.contestants, ...parsed.data.judges].map((entry) => entry.setup));
  }

  function refuseUnfinishedRace(): AgentRefusalReply | null {
    if (isAgentRaceStarting) return refusal(409, 'another agent is starting an Arena race, and an agent may start a race only when none is unfinished');
    const liveSessionIds = new Set(listAllSessions().map((session) => session.id));
    const unfinishedRace = races?.status().races.find((race) => race.winnerContestantId === null && Object.values(race.sessionIdByContestant).some((sessionId) => liveSessionIds.has(sessionId)));
    if (!unfinishedRace) return null;
    return refusal(409, `race ${unfinishedRace.id} still has contestant sessions open and no winner, and an agent may start a race only when none is unfinished`);
  }

  async function startArenaRace(session: Session, spec: Record<string, unknown>): Promise<AgentReplyOf<'arena'>> {
    if (roleFactsOf(session).isSpawnedChild) return refusal(403, 'a spawned session cannot start an Arena race, because every contestant is a new operator session');
    if (spec.check !== undefined && spec.check !== null) return refusal(403, 'an agent cannot set a race check, because Glimmervoid runs it outside every session\'s permission prompts; the operator can add one in the Arena tab');
    if (hasContestantOutsideOperatorHome(spec)) return refusal(403, 'an agent cannot race a contestant in a clean home, because a clean home drops the operator\'s own denied tools and hooks; the operator can choose one in the Arena tab');
    const raceSpec = { ...spec, version: 1, repoPath: session.path };
    const unsafeLaunchArgument = unsafeLaunchArgumentOf(raceSpec);
    if (unsafeLaunchArgument !== null) return refusal(400, `an agent cannot race the model or option value "${unsafeLaunchArgument}", because it reaches the agent's command line; use letters, digits and . _ : / [ ] -`);
    if (!startRace) return refusal(503, 'Arena is not running in this Glimmervoid');
    const holdReason = await readBudgetHoldReason();
    if (holdReason !== null) return refusal(429, `no new sessions: ${holdReason}`);
    const unfinishedRefusal = refuseUnfinishedRace();
    if (unfinishedRefusal) return unfinishedRefusal;
    isAgentRaceStarting = true;
    try {
      const memoryShortfall = await describeMemoryShortfall();
      if (memoryShortfall) return refusal(503, memoryShortfall);
      const started = await startRace(raceSpec, { dangerouslySkipPermissions: session.dangerouslySkipPermissions, saneYolo: session.saneYolo });
      return started.ok ? { status: 200, body: { ok: true, raceId: started.raceId, warning: started.error } } : refusal(409, started.error);
    } finally {
      isAgentRaceStarting = false;
    }
  }

  async function arena(session: Session, request: AgentArenaRequest): Promise<AgentReplyOf<'arena'>> {
    if (!races) return refusal(503, 'Arena is not running in this Glimmervoid');
    if (request.sub === 'start') return startArenaRace(session, request.spec);
    if (request.sub === 'races') return { status: 200, body: { ok: true, races: races.status().races } };
    if (request.sub === 'race') {
      const race = races.status().races.find((candidate) => candidate.id === request.race);
      return race ? { status: 200, body: { ok: true, race } } : refusal(404, `no loaded race is named ${request.race}`);
    }
    if (request.sub === 'judge') {
      const judged = await races.judge(request.race);
      return judged.ok ? { status: 200, body: { ok: true } } : refusal(409, judged.error);
    }
    const diff = await races.contestantDiffText(request.race, request.contestant);
    return diff.ok ? { status: 200, body: { ok: true, diff: diff.diff } } : refusal(404, diff.error);
  }

  let wargamesStartState: 'idle' | 'starting' = 'idle';

  function unsafeWargamesLaunchArgumentOf(candidateSpec: Record<string, unknown>): string | null {
    const parsed = WargamesMatchSpec.safeParse(candidateSpec);
    if (!parsed.success) return null;
    return unsafeLaunchValueOf(parsed.data.seats.map((seat) => seat.setup));
  }

  function refuseActiveWargamesMatch(): AgentRefusalReply | null {
    if (wargamesStartState === 'starting') return refusal(409, 'another agent is starting a Wargames match, and an agent may start a match only when none is active');
    const activeMatch = wargamesRunner?.statusFrame().matches.find((match) => match.status === 'lobby' || match.status === 'seating' || match.status === 'running');
    if (activeMatch) return refusal(409, `match ${activeMatch.matchId} is still ${activeMatch.status}, and an agent may start a Wargames match only when none is active`);
    const openSeatSession = listAllSessions().find((liveSession) => !liveSession._destroyed && wargamesRunner?.isWargamesSession(liveSession.id) === true);
    if (openSeatSession) return refusal(409, `Wargames seat session ${openSeatSession.name} is still open, and an agent may start a Wargames match only when no seat sessions remain open`);
    return null;
  }

  async function startWargamesMatch(session: Session, spec: Record<string, unknown>): Promise<AgentReplyOf<'wargames'>> {
    if (roleFactsOf(session).isSpawnedChild) return refusal(403, 'a spawned session cannot start a Wargames match, because every seat is a new operator session');
    const matchSpec = { ...spec, version: 1 };
    const unsafeLaunchArgument = unsafeWargamesLaunchArgumentOf(matchSpec);
    if (unsafeLaunchArgument !== null) return refusal(400, `an agent cannot launch a Wargames seat with the model or option value "${unsafeLaunchArgument}", because it reaches the agent's command line; use letters, digits and . _ : / [ ] -`);
    if (!startWargames) return refusal(503, 'Wargames is not running in this Glimmervoid');
    const holdReason = await readBudgetHoldReason();
    if (holdReason !== null) return refusal(429, `no new sessions: ${holdReason}`);
    const activeRefusal = refuseActiveWargamesMatch();
    if (activeRefusal) return activeRefusal;
    wargamesStartState = 'starting';
    try {
      const memoryShortfall = await describeMemoryShortfall();
      if (memoryShortfall) return refusal(503, memoryShortfall);
      const started = await startWargames(matchSpec, { dangerouslySkipPermissions: session.dangerouslySkipPermissions, saneYolo: session.saneYolo });
      return started.ok ? { status: 200, body: { ok: true, matchId: started.matchId, warning: started.error } } : refusal(409, started.error);
    } finally {
      wargamesStartState = 'idle';
    }
  }

  async function wargames(session: Session, request: AgentWargamesRequest): Promise<AgentReplyOf<'wargames'>> {
    if (!wargamesRunner) return refusal(503, 'Wargames is not running in this Glimmervoid');
    if (request.sub === 'start') return startWargamesMatch(session, request.spec);
    if (request.sub === 'matches') return { status: 200, body: { ok: true, matches: wargamesRunner.statusFrame().matches } };
    if (request.sub === 'match') {
      const match = wargamesRunner.statusFrame().matches.find((candidate) => candidate.matchId === request.match);
      return match ? { status: 200, body: { ok: true, match } } : refusal(404, `no Wargames match is named ${request.match}`);
    }
    if (request.sub === 'abort') {
      if (roleFactsOf(session).isSpawnedChild) return refusal(403, 'a spawned session cannot abort a Wargames match');
      const aborted = await wargamesRunner.abortMatch(request.match, request.reason ?? 'Aborted by agent');
      return aborted.ok ? { status: 200, body: { ok: true } } : refusal(409, aborted.error);
    }
    return { status: 200, body: { ok: true, history: wargamesRunner.historyFrame().history } };
  }

  function githubLanesUnavailable(): AgentRefusalReply {
    return refusal(503, 'GitHub lanes are not available in this Glimmervoid');
  }

  const handlers: AgentVerbHandlers = {
    spawn: spawnReply,
    send,
    read,
    close,
    answer,
    attention,
    sessions: () => ({ status: 200, body: { ok: true, sessions: liveSessionRows() } }),
    push,
    edit,
    done,
    check,
    limits: (session) => ({ status: 200, body: limits(session) }),
    review: (_session, { pullRequestKey }) => review(pullRequestKey),
    reviews: (_session, { pullRequestKey }) => reviews(pullRequestKey),
    prs: () => (operatorState ? { status: 200, body: projectMyPrs(operatorState.myPrsStatus()) } : githubLanesUnavailable()),
    'link-pr': (session, { pullRequestKey }) => linkPr(session, pullRequestKey),
    settings: (_session, request) => settings(request),
    why: (session, { target }) => why(session, target),
    comments,
    checkout,
    packs,
    need: async (session, { names, reason, waitSeconds, rejected }) => (secrets ? { status: 200, body: await secrets.needWithin(needingSessionOf(session), names, reason ?? null, (waitSeconds ?? 0) * 1000, rejected ?? []) } : refusal(503, 'secrets are not available in this Glimmervoid')),
    secrets: async (session) => (secrets ? { status: 200, body: await secrets.envFor(needingSessionOf(session)) } : refusal(503, 'secrets are not available in this Glimmervoid')),
    arena,
    wargames,
    wake: (session, request) => wakes.handleAgent(session, request),
    claim: (session, request) => {
      if (!fileClaims) return refusal(503, 'file claims are not available in this Glimmervoid');
      const outcome = fileClaims.handle({ id: session.id, name: session.name, projectPath: session.path, rootDir: session.worktreeDir ?? session.path, cwd: session.effectiveCwd() }, request);
      return outcome.ok ? { status: 200, body: outcome.reply } : refusal(outcome.status, outcome.error);
    },
    preview: (session, request) => (sessionPreviews ? { status: 200, body: sessionPreviews.handle(session.id, request) } : refusal(503, 'previews are not available in this Glimmervoid')),
    display: async (session, request) => {
      if (!sessionDisplays) return refusal(503, 'displays are not available in this Glimmervoid');
      const outcome = await sessionDisplays.handle({ id: session.id, cwd: session.effectiveCwd() }, request);
      return outcome.ok ? { status: 200, body: outcome.reply } : refusal(outcome.status, outcome.error);
    },
    memory: async (session, request) => {
      const outcome = await memory.handle({ projectPath: session.path, name: session.name }, request);
      return outcome.ok ? { status: 200, body: outcome.reply } : refusal(outcome.status, outcome.error);
    },
    codemap: async (session, request) => {
      if (!codemap) return refusal(503, 'the code map is not available in this Glimmervoid');
      if (session.isStudioMain) return studioCodemapReply(codemap, request);
      const outcome = await codemap.handle({ repoDir: session.path, worktreeDir: session.worktreeDir, sessionId: session.id }, repoRelativeCodemapRequest(session.worktreeDir ?? session.path, request));
      return outcome.ok ? { status: 200, body: outcome.reply } : refusal(outcome.status, outcome.error);
    },
    whiteboard,
  };

  return { handlers, roleFactsOf };
}

export { createAgentVerbHandlers };
