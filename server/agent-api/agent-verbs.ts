import crypto from 'node:crypto';
import path from 'node:path';
import { comparableDirectoryPath } from '../../shared/canonical-paths.ts';
import { SPAWNED_SESSIONS_DEFAULT } from '../../shared/settings-ranges.ts';
import { COMMAND_ROUTES, describeSessionLimits } from '../../session/core/session-routes.ts';
import type { SessionRoleFacts } from '../../session/core/session-routes.ts';
import type { Session } from '../../session/sessions.ts';
import type { AgentAnswerRequest, AgentCheckoutRequest, AgentAttentionReply, AgentAttentionRequest, AgentBoardRow, AgentCloseRequest, AgentCommentsRequest, AgentDoneRequest, AgentEditRequest, AgentLimitsReply, AgentPacksRequest, AgentPushRequest, AgentReadRequest, AgentSendRequest, AgentSettingsRequest, AgentSpawnInput } from '../../shared/contracts/session.ts';
import type { AgentWakeRequest } from '../../shared/contracts/wakes.ts';
import { manualPrLink } from '../../session/core/session-pr-links-core.ts';
import { crowdedSpawnNote, describePushLanding, projectMyPrs } from '../core/agent-api-core.ts';
import { parseChannelReadCursor } from '../core/child-channel-core.ts';
import { validateChildReplyAgainstContract } from '../core/output-contract-core.ts';
import { accountsReply } from './account-limits.ts'; import { handleSteeringVerb, resolveSendWords, resolveSpawnInput } from './operator-steering.ts';
import { openComments } from '../review/review-state-core.ts';
import type { AgentRefusalReply, AgentReplyOf } from '../core/agent-api-core.ts';
import { AGENT_LANE_TAG } from './agent-api-context.ts';
import type { AgentApiRuntime, AgentVerbHandlers } from './agent-api-context.ts';
import type { ChildChannels } from './child-channels.ts';
import { refusal } from './child-requests.ts';
import type { ChildRequests } from './child-requests.ts';
import type { CheckoutResolver } from './checkout-resolution.ts';
import type { PlacedChildren } from './placed-children.ts';
import type { AgentSpawner } from './agent-spawn.ts';
import type { WakeWiring } from '../wakes/wake-wiring.ts';
import type { MemoryStore } from '../memory-store.ts';
import { configuredWorktreeRoot } from '../core/integration-branch-core.ts';
import { clock } from '../../shared/clock.ts';
import { AGENT_MESSAGE_SENT_EVENT } from '../../shared/contracts/trace.ts';
import type { AgentMessageSignal } from '../../shared/contracts/trace.ts';
import { createPlanRuns } from '../plan-run-wiring.ts';
import type { PlanRunPorts } from '../plan-run-wiring.ts';
import type { WhiteboardAgentRequest } from '../../shared/contracts/whiteboard.ts';
import { checkCommand } from 'cc-safety-net/api';
import { agentDoneCheckIdOf } from '../../shared/contracts/verification.ts';

const UNUSABLE_DIRECTORY_RULE_ID = 'cwd.requested-unusable';
const AGENT_REPLY_WAIT_LIMIT_MS = 45_000;
const STILL_RUNNING_TICKET_KEEP_MS = 10 * 60_000;
const UNKNOWN_TICKET_ERROR = 'that ticket is unknown here: it belongs to another call, or its work finished over 10 minutes ago; call again without a ticket to start anew';

function whiteboardCallerOf(session: Session) {
  return { id: session.id, name: session.name, project: session.path, cwd: session.effectiveCwd() };
}

function needingSessionOf(session: Session): { id: string; project: string; cwd: string } {
  return { id: session.id, project: session.path, cwd: session.effectiveCwd() };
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

interface WakeVerbDeps {
  isSpawnedChild: boolean;
  channels: ChildChannels;
  placedChildren: PlacedChildren;
  wakes: WakeWiring;
}

function handleWakeVerb(session: Session, request: AgentWakeRequest, { isSpawnedChild, channels, placedChildren, wakes }: WakeVerbDeps): Promise<AgentReplyOf<'wake'>> | AgentReplyOf<'wake'> {
  if (request.sub === 'sources' || request.child === undefined) return wakes.handleAgent(session, request);
  if (isSpawnedChild) return refusal(403, 'a spawned session can only manage its own wakes');
  const owned = channels.findChildOf(session, request.child);
  if (!owned.ok) return refusal(404, owned.error);
  if (placedChildren.isPlaced(owned.channel.childId)) return refusal(409, `${owned.channel.childName} runs on another machine; have that child schedule its own wakes locally`);
  const childSession = channels.liveSessionOf(owned.channel.childId);
  if (!childSession) return refusal(409, `${owned.channel.childName} is not live, so its wakes cannot be changed`);
  return wakes.handleAgent(childSession, request, { origin: 'parent', setByName: session.name });
}

async function ownSessionCheckoutReply(session: Session, repoPath: string, isFullHistory: boolean): Promise<AgentReplyOf<'checkout'> | null> {
  if (!isFullHistory) return null;
  const [targetKey, sessionKey, worktreeKey] = await Promise.all([
    comparableDirectoryPath(repoPath),
    comparableDirectoryPath(session.path),
    session.worktreeDir === null ? Promise.resolve(null) : comparableDirectoryPath(session.worktreeDir),
  ]);
  if (targetKey !== sessionKey && targetKey !== worktreeKey) return null;
  return { status: 200, body: { ok: true, path: session.worktreeDir ?? session.path, branch: session.getWorktreeCarry()?.branch ?? '' } };
}

interface ChildParentReplyArgs {
  runtime: AgentApiRuntime;
  postSaved: ChildRequests['postSaved'];
  session: Session;
  text: string;
  noteAgentMessage: (sender: Session, toSessionId: string, direction: AgentMessageSignal['direction']) => void;
  capturedContract: ReturnType<AgentApiRuntime['childRecord']['outputContractOf']>;
}

function sendChildReplyToParent({ runtime, postSaved, session, text, noteAgentMessage, capturedContract }: ChildParentReplyArgs): AgentReplyOf<'send'> | Promise<AgentReplyOf<'send'>> {
  const outputContract = capturedContract ?? runtime.childRecord.outputContractOf(session.id);
  let replyText = text;
  if (outputContract !== null) {
    const checked = validateChildReplyAgainstContract(outputContract, text);
    if (!checked.ok) return refusal(400, checked.error);
    replyText = checked.canonicalText;
  }
  const parentId = runtime.channelsByChildId.get(session.id)?.parentId;
  if (parentId) noteAgentMessage(session, parentId, 'toParent');
  return postSaved(session.id, 'toParent', 'child', replyText);
}

function createAgentVerbHandlers(runtime: AgentApiRuntime, channels: ChildChannels, { spawn }: AgentSpawner, { answerChild, closeChild, postSaved, sendToLiveChild }: ChildRequests, placedChildren: PlacedChildren, { resolveCheckoutRepo }: CheckoutResolver, wakes: WakeWiring, memory: MemoryStore) {
  const { config, agentSessions, listBoardSessions, sessionDocs, operatorState, whiteboards, lookupWhy, channelsByChildId, secrets, reviewComments, fileClaims, sessionDisplays, verification } = runtime;
  const waitedCalls = createWaitedCalls(AGENT_REPLY_WAIT_LIMIT_MS, STILL_RUNNING_TICKET_KEEP_MS);
  const planRuns = createPlanRuns({ warn: (message) => runtime.logger?.warn(message) });
  const { noteDoneChecked, drain, drainAtCursor, ownedChannels, findChildOf, findSiblingOf, tellParent } = channels;

  function roleFactsOf(session: Session): SessionRoleFacts {
    return {
      isEphemeral: session.ephemeral,
      isSpawnedChild: agentSessions.has(session.id) && session.id.startsWith(`${AGENT_LANE_TAG}-`),
      hasOwnWorktree: session.hasOwnWorktree,
    };
  }

  function attention(session: Session, request: AgentAttentionRequest): AgentReplyOf<'attention'> {
    const reply: AgentAttentionReply = session.raiseAttention('agent', request.note);
    return { status: reply.ok ? 200 : 429, body: reply };
  }

  function liveSessionRows(): AgentBoardRow[] {
    const homeRows = listBoardSessions().map((session) => ({ id: session.id, name: session.name, agent: session.agentId, state: session.state, ephemeral: session.ephemeral }));
    return [...homeRows, ...placedChildren.liveRows()];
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
    if (!shown.body.ok) return refusal(shown.status, `${check.text}\n\nThe preview is served on this machine at ${page.url}, but the board card was not placed: ${shown.body.error}`);
    const note = 'note' in shown.body && typeof shown.body.note === 'string' ? shown.body.note : 'showed the preview on this session board';
    return { status: 200, body: { ok: true, text: `${check.text}\n\nPreview: ${note}. Glimmervoid serves it on this machine at ${page.url}, and to a paired device only inside the board card, and re-reads the pack folder on each reload; panel actions only say what they would send.`, hasProblem: check.hasProblem } };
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
    noteDoneChecked(session.id);
    const lines = outcome.run.checks.map((outcomeOfCheck) => ({ line: session.agentDoneLines.find((_line, index) => agentDoneCheckIdOf(index) === outcomeOfCheck.id)?.text ?? outcomeOfCheck.id, command: outcomeOfCheck.command, status: outcomeOfCheck.status, output: outcomeOfCheck.status === 'pass' ? '' : outcomeOfCheck.outputTail }));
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
      isStepHeldByBranch: async () => false,
      tellRunner: (childId, text) => {
        if (tellParent(childId, text)) return;
        runtime.logger?.warn(`[plan run] ${text}`);
        if (!session._destroyed) session.raiseAttention('agent', text);
      },
    };
  }

  function whiteboard(session: Session, request: WhiteboardAgentRequest): Promise<AgentReplyOf<'whiteboard'>> | AgentReplyOf<'whiteboard'> {
    if (!whiteboards) return refusal(503, 'whiteboards are not available in this Glimmervoid');
    if (request.sub !== 'run') return whiteboards.handleAgent(whiteboardCallerOf(session), request);
    const spawnVerdict = COMMAND_ROUTES.spawn(roleFactsOf(session));
    if (!spawnVerdict.answers) return refusal(403, `whiteboard run spawns a session per ready step, and ${spawnVerdict.reason}`);
    return planRuns.run(request.board, planRunPortsOf(session, whiteboards));
  }

  async function spawnReply(session: Session, request: AgentSpawnInput): Promise<AgentReplyOf<'spawn'>> {
    const resolved = await resolveSpawnInput(session, request, runtime); if (!resolved.ok) return refusal(resolved.status, resolved.error);
    const outcome = resolved.request.machine === undefined ? await spawn(session, resolved.request) : await placedChildren.place(session, resolved.request, resolved.request.machine);
    if (!outcome.ok) return { status: outcome.status, body: { ok: false, error: outcome.error } };
    const note = `this session owns ${outcome.name} until the task is done: glimmervoid read ${outcome.sessionId} reads its messages, glimmervoid send ${outcome.sessionId} <text> steers it, and glimmervoid close ${outcome.sessionId} ends it and discards its worktree, refusing while it holds work that is not on the integration branch unless you add --discard`;
    const advice = [outcome.unpushedNote, crowdedSpawnNote(session.agentSpawnBudget().liveChildren, config.spawnedSessionsMax ?? SPAWNED_SESSIONS_DEFAULT, 'spawned sessions')].filter(Boolean).join('. ');
    return { status: 200, body: { ok: true, sessionId: outcome.sessionId, name: outcome.name, note, ...(advice ? { advice } : {}) } };
  }

  async function sendToSibling(session: Session, target: string, text: string): Promise<AgentReplyOf<'send'>> {
    if (!text) return refusal(400, 'send needs text, for example glimmervoid send --to <sibling> I am editing server/api.ts');
    const sibling = findSiblingOf(session, target);
    if (!sibling.ok) return refusal(404, sibling.error);
    if (placedChildren.isPlaced(sibling.channel.childId)) return refusal(409, `${sibling.channel.childName} runs on another machine, where only your parent can message it; ask your parent to pass this on`);
    const limit = channels.checkSiblingSend(session, sibling.channel.childId, text); if (!limit.ok) return refusal(429, limit.reason);
    const reply = await sendToLiveChild(sibling.channel, `${session.name} (${session.id}): ${text}`, 'sibling');
    if (reply.body.ok) { limit.commit(); noteAgentMessage(session, sibling.channel.childId, 'toSibling'); } return reply;
  }

  async function send(session: Session, request: AgentSendRequest): Promise<AgentReplyOf<'send'>> {
    const isChildTarget = request.to === undefined && (!channelsByChildId.has(session.id) || findChildOf(session, request.words?.[0] ?? '').ok);
    const capturedContract = isChildTarget ? null : runtime.childRecord.outputContractOf(session.id);
    const resolved = await resolveSendWords(session, request, isChildTarget, runtime); if (!resolved.ok) return refusal(resolved.status, resolved.error);
    if (request.to !== undefined) return sendToSibling(session, request.to, resolved.words.join(' ').trim());
    return isChildTarget ? sendToChild(session, resolved.words) : sendChildReplyToParent({ runtime, postSaved, session, text: resolved.words.join(' '), noteAgentMessage, capturedContract });
  }

  async function sendToChild(session: Session, words: readonly string[]): Promise<AgentReplyOf<'send'>> {
    const [target = '', ...textWords] = words;
    const text = textWords.join(' ').trim();
    if (!text) return refusal(400, 'send needs the spawned session and the text, for example glimmervoid send <child> fix the failing test');
    const owned = findChildOf(session, target);
    if (!owned.ok) return refusal(404, owned.error);
    const reply = placedChildren.isPlaced(owned.channel.childId) ? await placedChildren.send(owned.channel, text) : await sendToLiveChild(owned.channel, text);
    if (reply.body.ok) noteAgentMessage(session, owned.channel.childId, 'toChild');
    return reply;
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

  function answer(session: Session, request: AgentAnswerRequest): AgentReplyOf<'answer'> | Promise<AgentReplyOf<'answer'>> {
    const owned = findChildOf(session, request.child);
    if (!owned.ok) return refusal(404, owned.error);
    return placedChildren.isPlaced(owned.channel.childId) ? placedChildren.answer(owned.channel, request) : answerChild(owned.channel, request);
  }

  async function close(session: Session, { child, discard = false }: AgentCloseRequest): Promise<AgentReplyOf<'close'>> {
    const owned = findChildOf(session, child);
    if (!owned.ok) return refusal(404, owned.error);
    return placedChildren.isPlaced(owned.channel.childId) ? placedChildren.close(owned.channel, discard) : closeChild(owned.channel, discard);
  }

  async function checkout(session: Session, { repo, full, ticket }: AgentCheckoutRequest): Promise<AgentReplyOf<'checkout'>> {
    const checkedOut = await waitedCalls.run(`checkout:${session.id}:${repo}${full ? ':full' : ''}`, ticket, 'joins-a-running-run', () => checkoutNow(session, repo, full === true));
    if (checkedOut.kind === 'unknown-ticket') return refusal(410, UNKNOWN_TICKET_ERROR);
    if (checkedOut.kind === 'still-running') return { status: 200, body: { ok: true, finished: false, ticket: checkedOut.ticket, note: `the checkout of ${repo} is still cloning; call checkout again with this ticket to get its outcome` } };
    return checkedOut.value;
  }

  async function checkoutNow(session: Session, repo: string, isFullHistory: boolean): Promise<AgentReplyOf<'checkout'>> {
    const resolved = await resolveCheckoutRepo(repo, { isFullHistory });
    if (!resolved.ok) return refusal(404, resolved.error);
    const ownReply = await ownSessionCheckoutReply(session, resolved.repoPath, isFullHistory);
    if (ownReply) return ownReply;
    const added = await session.addCheckout({ repoPath: resolved.repoPath, checkoutRoot: configuredWorktreeRoot(config, resolved.repoPath) });
    return added.ok ? { status: 200, body: added } : refusal(409, added.error);
  }

  function githubLanesUnavailable(): AgentRefusalReply {
    return refusal(503, 'GitHub lanes are not available in this Glimmervoid');
  }

  const handlers: AgentVerbHandlers = {
    spawn: spawnReply,
    send,
    read, steering: (session, request) => handleSteeringVerb(session, request, runtime),
    close,
    answer,
    attention,
    sessions: () => ({ status: 200, body: { ok: true, sessions: liveSessionRows() } }),
    push,
    edit,
    done,
    check,
    limits: (session) => ({ status: 200, body: limits(session) }),
    prs: () => (operatorState ? { status: 200, body: projectMyPrs(operatorState.myPrsStatus()) } : githubLanesUnavailable()),
    'link-pr': (session, { pullRequestKey }) => linkPr(session, pullRequestKey),
    settings: (_session, request) => settings(request),
    why: (session, { target }) => why(session, target),
    comments,
    checkout,
    packs,
    need: async (session, { names, reason, waitSeconds, rejected }) => (secrets ? { status: 200, body: await secrets.needWithin(needingSessionOf(session), names, reason ?? null, (waitSeconds ?? 0) * 1000, rejected ?? []) } : refusal(503, 'secrets are not available in this Glimmervoid')),
    secrets: async (session, { only }) => (secrets ? { status: 200, body: await secrets.envFor(needingSessionOf(session), only) } : refusal(503, 'secrets are not available in this Glimmervoid')),
    wake: (session, request) => handleWakeVerb(session, request, { isSpawnedChild: roleFactsOf(session).isSpawnedChild, channels, placedChildren, wakes }),
    claim: (session, request) => {
      if (!fileClaims) return refusal(503, 'file claims are not available in this Glimmervoid');
      const outcome = fileClaims.handle({ id: session.id, name: session.name, projectPath: session.path, rootDir: session.worktreeDir ?? session.path, cwd: session.effectiveCwd() }, request);
      return outcome.ok ? { status: 200, body: outcome.reply } : refusal(outcome.status, outcome.error);
    },
    display: async (session, request) => {
      if (!sessionDisplays) return refusal(503, 'displays are not available in this Glimmervoid');
      const outcome = await sessionDisplays.handle({ id: session.id, cwd: session.effectiveCwd() }, request);
      return outcome.ok ? { status: 200, body: outcome.reply } : refusal(outcome.status, outcome.error);
    },
    memory: async (session, request) => {
      const outcome = await memory.handle({ projectPath: session.path, name: session.name }, request);
      return outcome.ok ? { status: 200, body: outcome.reply } : refusal(outcome.status, outcome.error);
    },
    whiteboard, accounts: (session) => accountsReply(session, runtime), machines: () => placedChildren.machinesReply(),
  };

  return { handlers, roleFactsOf };
}

export { createAgentVerbHandlers };
