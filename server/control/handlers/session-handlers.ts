import fs from 'node:fs';
import { heldFollowUpStepAfterHook, planDecisionFollowUpText } from '../../../session/core/plan-gate-core.ts';
import os from 'node:os';
import path from 'node:path';
import { SHELL_AGENT_ID } from '../../../shared/contracts/index.ts';
import { providerRefusalOf, unsafeLaunchValueOf } from '../../../shared/agent-models-core.ts';
import type { ClientMessageOf } from '../../../shared/contracts/index.ts';
import { CLIENT_LOG_TEXT_MAX_CHARS } from '../../../shared/contracts/control-messages.ts';
import type { KeptWorkPath } from '../../../shared/contracts/control-messages.ts';
import { SESSION_NAME_PATTERN, SESSION_NAME_RULE_TEXT, TASK_TITLE_MAX_LENGTH, TaskTitle } from '../../../shared/contracts/session.ts';
import { BETWEEN_TURN_STATES, KILLABLE_STATES, STATES } from '../../../shared/states.ts';
import { errorMessage } from '../../../shared/text.ts';
import { DEFAULT_AGENT_ID, canRunUnderAccount, getAdapter, isKnownAgentId } from '../../../session/adapters/index.ts';
import { decideSessionDriver } from '../../../session/core/session-driver-core.ts';
import { resolveNewSessionAccount } from '../../../session/core/agent-account-core.ts';
import { RESUME_ID_RE, resolveResumeTarget } from '../../../session/core/auto-resume.ts';
import { claudeProjectsDir, listRepoConversations } from '../../../session/core/conversation-history.ts';
import { planQuickSession } from '../../session/core/quick-session-core.ts';
import { startToRemember, withRememberedStart } from '../../core/start-picks-request-core.ts';
import { emptyStartPicks } from '../../../shared/start-picks-core.ts';
import { currentAgentModelCatalog } from '../../agent-models/agent-models.ts';
import { manualPrLink } from '../../../session/core/session-pr-links-core.ts';
import { listDroppedRepoPaths, planWorkspaceMembers } from '../../../session/core/workspace-core.ts';
import type { DeliverySettlement } from '../../../session/core/input-delivery-core.ts';
import type { Session, SnoozeRefusal } from '../../../session/sessions.ts';
import type { ControlSocket } from '../../backend/backend-websockets.ts';
import { ABORT_CONFIG_SAVE } from '../../config-store.ts';
import type { ProjectEntry } from '../../config-store.ts';
import type { ControlHandlerDeps } from '../../control-handlers.ts';
import { sanitizeOneLine } from '../../core/text-core.ts';
import { runGit } from '../../git/git-exec.ts';
import { machineSkipsPermissionsByDefault } from '../../session/core/session-registry-core.ts';
import { decidePermissions } from '../../../shared/session-permissions.ts';
import { resolvePackageBin } from '../../runtime-paths.ts';
import { studioHomeDir, wakeOrchestrator } from '../../board-session/studio-main.ts';
import { isBranchWorkLanded } from '../../board-session/landed-branches.ts';
import { branchParentIdOf } from '../../../shared/parent-link.ts';
import { ORCHESTRATOR_NAME, ORCHESTRATOR_RUN_SETTINGS } from '../../core/studio-main-core.ts';
import { projectDirCandidates } from '../../usage/core/usage-scan-core.ts';
import type { ControlContext, MutatingControlMessage } from '../control-context.ts';
import { SESSION_GONE_TEXT, isExistingDirectory, missingFolderError, replyTo, sendError } from '../control-context.ts';
import type { ControlHandlerGroup, ControlHandlerTable, InvalidReplyTable } from '../core/control-dispatch-core.ts';
import { clock } from '../../../shared/clock.ts';
import { buildIssuePrompt, deriveIssueSessionName } from '../../github/core/github-issue-prompt-core.ts';

const STUDIO_WORKSPACE_TEXT = 'Studio opens one repo at a time; pick a single repo folder.';
const UNREADABLE_SECRET_DECISION_TEXT = 'The server could not read this answer. A value may be too long to save.';

type AddSessionRefusal = { error: string };
type AddSessionOutcome = { ok: true; sessionId: string } | { ok: false; error: string };
type AddSessionReply = (outcome: AddSessionOutcome) => void;
type HeadlessAddSession = Pick<AddSessionRequest, 'name' | 'path'> & Partial<AddSessionRequest>;
type AddSessionRequest = ClientMessageOf<'add-session'>;
type RunSettings = Partial<ProjectEntry>;
type RemovalRefusal = { ok: false; error: string; canDiscardWork?: boolean; keptPaths?: KeptWorkPath[] };
type SessionRemoval = { ok: true } | RemovalRefusal;
type DiscardSession = (id: string) => Promise<SessionRemoval>;

const CONVERSATION_HISTORY_GIT_TIMEOUT_MS = 20000;
const LIMIT_RESET_WAKE_TEXT = 'continue';
const SIGN_IN_NOT_SUBMITTED_TEXT_BY_SETTLEMENT: Readonly<Record<Exclude<DeliverySettlement, 'submitted'>, string>> = {
  pasted: 'The sign-in command is in the agent input box but was not sent, because text typed in the terminal is still waiting there. Open Terminal to send or clear it.',
  withheld: 'The sign-in command is in the agent input box but was not sent, because you typed in the terminal meanwhile. Open Terminal to send or clear it.',
  expired: 'The session did not get ready for the sign-in command in time.',
  dropped: 'The session stopped before the sign-in command was sent.',
};
const NO_LIMIT_TO_WAIT_ON_TEXT = 'This session has no usage limit waiting to reset.';


async function runGitForConversationHistory(args: string[], cwd: string): Promise<string> {
  const result = await runGit(args, { cwd, timeoutMs: CONVERSATION_HISTORY_GIT_TIMEOUT_MS, trim: false });
  if (!result.ok) throw result.error;
  return result.out;
}

interface SessionHandlerGroup extends ControlHandlerGroup {
  removeExitedSession(id: string): void;
  closeSession(id: string): Promise<SessionRemoval>;
  discardSession(id: string): Promise<SessionRemoval>;
}

function createSessionHandlers(context: ControlContext, deps: ControlHandlerDeps): SessionHandlerGroup {
  const { sessions, agentSessions, findSession, liveSessionNames, findConfiguredProject, createProjectSession, replyApplied } = context;
  const {
    markChildWorktreeDiscard = null,
    sessionWakes = null,
    config,
    configStore,
    broadcastControl,
    applyConfigReload,
    getMyPrsStatus = null,
    conversationFs = fs,
    conversationGit = runGitForConversationHistory,
    conversationProjectsDir = claudeProjectsDir(process.env, os.homedir()),
    secrets = null,
    agentAccounts = null,
    packLaunchers = null,
    testSecretSource = null,
    readGithubIssue = null,
    startPicks = null,
  } = deps;

  function replySessionAction(
    ws: ControlSocket,
    msg: MutatingControlMessage,
    outcome: { ok: boolean; error?: string | null; id?: string },
    legacyError?: { id?: string; alwaysSendError?: boolean },
  ): void {
    const error = outcome.error ?? null;
    replyApplied(ws, msg, 'session-action-result', { ...(outcome.id ? { id: outcome.id } : {}), ok: outcome.ok, error });
    if (outcome.ok || !error) return;
    if (legacyError?.alwaysSendError || typeof msg.requestId !== 'string' || msg.requestId.length === 0) {
      sendError(ws, error, legacyError?.id ? { id: legacyError.id } : {});
    }
  }

  async function handleSecretDecision(msg: ClientMessageOf<'secret-decision'>, ws: ControlSocket): Promise<void> {
    if (!secrets) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: 'Secret requests are unavailable on this host.' }, { id: msg.id });
      return;
    }
    const refusal = await secrets.decide(msg);
    replySessionAction(ws, msg, { id: msg.id, ok: !refusal, error: refusal }, { id: msg.id });
  }

  async function handleSecretRevoke(msg: ClientMessageOf<'secret-revoke'>, ws: ControlSocket): Promise<void> {
    if (!secrets) {
      replySessionAction(ws, msg, { ok: false, error: 'Secret approvals are unavailable on this host.' });
      return;
    }
    const refusal = await secrets.revoke(msg);
    replySessionAction(ws, msg, { ok: !refusal, error: refusal });
  }

  async function handleAgeFileRemove(msg: ClientMessageOf<'age-file-remove'>, ws: ControlSocket): Promise<void> {
    if (!secrets) {
      replySessionAction(ws, msg, { ok: false, error: 'Secret approvals are unavailable on this host.' });
      return;
    }
    const refusal = await secrets.removeAgeFileName(msg);
    replySessionAction(ws, msg, { ok: !refusal, error: refusal });
  }

  async function handleSecretSourceTest(msg: ClientMessageOf<'secret-source-test'>, ws: ControlSocket): Promise<void> {
    if (!testSecretSource) return replyTo(ws, msg, 'secret-source-test-result', { ok: false, message: 'Secrets are unavailable on this host.', detail: '' });
    replyTo(ws, msg, 'secret-source-test-result', await testSecretSource(msg.lookIn));
  }

  function dashboardPermissionFields(message: { agent?: string; dangerouslySkipPermissions?: boolean; saneYolo?: boolean }) {
    if (message.dangerouslySkipPermissions === false) return { dangerouslySkipPermissions: false, saneYolo: undefined };
    const cleared = { dangerouslySkipPermissions: undefined, saneYolo: undefined };
    if (message.saneYolo !== true) return cleared;
    const choice = decidePermissions({ isSaneYoloInstalled: !!resolvePackageBin('cc-safety-net', 'cc-safety-net'), isSaneYoloSettingOn: config.saneYolo !== false, isShell: isShellRequest(message) });
    return { ...cleared, ...choice.fields };
  }

  async function handleAddSession(request: AddSessionRequest, ws: ControlSocket): Promise<void> {
    if (!startPicks) {
      const decided: AddSessionRequest = { ...request, ...dashboardPermissionFields(request) };
      addSession(decided, socketReply(ws, decided), {});
      return;
    }
    const picks = await startPicks.current();
    const catalog = currentAgentModelCatalog();
    const remembered = withRememberedStart(request, picks, catalog, { defaultAgentId: DEFAULT_AGENT_ID, isKnownAgentId });
    const filled: AddSessionRequest = { ...remembered, ...dashboardPermissionFields(remembered) };
    const replyToSocket = socketReply(ws, filled);
    addSession(filled, (outcome) => {
      if (outcome.ok) void startPicks.record(startToRemember(filled, request.setup ?? null, DEFAULT_AGENT_ID, catalog));
      replyToSocket(outcome);
    }, {});
  }

  async function handleListStartPicks(msg: ClientMessageOf<'list-start-picks'>, ws: ControlSocket): Promise<void> {
    const picks = startPicks ? await startPicks.current() : emptyStartPicks();
    replyTo(ws, msg, 'start-picks', { picks });
  }

  function socketReply(ws: ControlSocket, msg: MutatingControlMessage): AddSessionReply {
    return (outcome) => {
      replyApplied(ws, msg, 'add-session-result', outcome.ok ? { ok: true, error: null, sessionId: outcome.sessionId } : { ok: false, error: outcome.error });
      if (!outcome.ok && !msg.requestId) sendError(ws, outcome.error);
    };
  }

  function startSession(request: HeadlessAddSession): Promise<AddSessionOutcome> {
    return new Promise((resolve) => {
      Promise.resolve(addSession({ ...request, type: 'add-session', requestId: undefined }, resolve, {}))
        .catch((error: unknown) => resolve({ ok: false, error: errorMessage(error) }));
    });
  }

  async function openStudioRepo(repoPath: string, msg: AddSessionRequest): Promise<void> {
    const { codemap = null, studioRepos = null } = deps;
    const pickedAgentId = msg.agent?.trim() ?? '';
    const listed = await codemap?.openArea(repoPath);
    if (!listed || !studioRepos || pickedAgentId === '') return;
    await studioRepos.setBranchAgent(listed.repoKey, { agentId: pickedAgentId, accountId: msg.accountId ?? null, setup: msg.setup ?? null });
  }

  function startStudio(msg: AddSessionRequest, reply: AddSessionReply, runSettings: RunSettings): void {
    const orchestratorId = wakeOrchestrator(sessions.values());
    if (orchestratorId !== null) {
      sendFirstPrompt(orchestratorId, msg.prompt);
      reply({ ok: true, sessionId: orchestratorId });
      return;
    }
    fs.mkdirSync(studioHomeDir(), { recursive: true });
    createAddedSession({ ...msg, path: studioHomeDir(), name: ORCHESTRATOR_NAME }, reply, { ...runSettings, ...ORCHESTRATOR_RUN_SETTINGS });
  }

  function addSession(request: AddSessionRequest, reply: AddSessionReply, runSettings: RunSettings): void {
    const msg = withShellDefaults(request);
    const refusal = shellAddSessionRefusal(msg) ?? addSessionRefusal(msg);
    if (refusal) {
      refuseAddSession(msg, reply, refusal);
      return;
    }
    if (!msg.studio) {
      createAddedSession(msg, reply, runSettings);
      return;
    }
    if (msg.repos) {
      refuseAddSession(msg, reply, { error: STUDIO_WORKSPACE_TEXT });
      return;
    }
    const repoPath = path.resolve(msg.path.trim());
    if (!isExistingDirectory(repoPath)) {
      refuseAddSession(msg, reply, { error: missingFolderError(msg.path) });
      return;
    }
    openStudioRepo(repoPath, msg).then(() => startStudio(msg, reply, runSettings)).catch((error: unknown) => reply({ ok: false, error: `The branch agent of ${path.basename(repoPath)} was not kept: ${errorMessage(error)}` }));
  }

  async function handlePackLaunch(msg: ClientMessageOf<'pack-launch'>, ws: ControlSocket): Promise<void> {
    if (!packLaunchers) {
      replyApplied(ws, msg, 'add-session-result', { ok: false, error: 'Pack launchers are unavailable on this host.' });
      return;
    }
    const outcome = await packLaunchers.launchRequest(msg.pack, msg.launcherId, liveSessionNames());
    if (!outcome.ok) {
      replyApplied(ws, msg, 'add-session-result', { ok: false, error: outcome.error });
      return;
    }
    const request: AddSessionRequest = { type: 'add-session', requestId: msg.requestId, ...outcome.request };
    addSession(request, socketReply(ws, msg), {});
  }

  async function handlePackSessionStart(msg: ClientMessageOf<'pack-session-start'>, ws: ControlSocket): Promise<void> {
    if (!packLaunchers) {
      replyApplied(ws, msg, 'add-session-result', { ok: false, error: 'Pack panels cannot start sessions on this host.' });
      return;
    }
    const { project, agent, model, effort, prompt, name } = msg;
    const outcome = await packLaunchers.panelSessionRequest(msg.pack, msg.panelId, { project, agent, model, effort, prompt, name }, liveSessionNames());
    if (!outcome.ok) {
      replyApplied(ws, msg, 'add-session-result', { ok: false, error: outcome.error });
      return;
    }
    const request: AddSessionRequest = { type: 'add-session', requestId: msg.requestId, ...outcome.request };
    addSession(request, socketReply(ws, msg), {});
  }

  function handleChatSend(msg: ClientMessageOf<'chat-send'>, ws: ControlSocket): void {
    const acceptedAt = clock.nowMs();
    const session = findSession(msg);
    if (!session) {
      replyApplied(ws, msg, 'chat-send-result', { id: msg.id, ok: false, acceptedAt, error: SESSION_GONE_TEXT });
      return;
    }
    const queued = session.queueChatMessage(msg.text, msg.attachments);
    if (queued.ok) {
      session.noteOperatorChatSend();
      if (session.state === STATES.DORMANT && agentSessions.get(session.id) !== session) session.start();
    }
    replyApplied(ws, msg, 'chat-send-result', { id: msg.id, ok: queued.ok, acceptedAt, ...(queued.ok ? {} : { error: queued.error }) });
  }

  function handleSignInStart(msg: ClientMessageOf<'sign-in-start'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replyApplied(ws, msg, 'sign-in-start-result', { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    const delivery = session.startSignIn((settlement) => {
      if (settlement === 'submitted') {
        replyApplied(ws, msg, 'sign-in-start-result', { id: msg.id, ok: true });
        return;
      }
      replyApplied(ws, msg, 'sign-in-start-result', { id: msg.id, ok: false, error: SIGN_IN_NOT_SUBMITTED_TEXT_BY_SETTLEMENT[settlement] });
    });
    if (delivery === null) {
      replyApplied(ws, msg, 'sign-in-start-result', { id: msg.id, ok: false, error: 'This agent signs in from its terminal.' });
      return;
    }
    if (delivery.ok) return;
    replyApplied(ws, msg, 'sign-in-start-result', { id: msg.id, ok: false, error: `The sign-in command could not be typed into the session: ${delivery.reason}.` });
  }

  function handleChatCancel(msg: ClientMessageOf<'chat-cancel'>, ws: ControlSocket): void {
    const cancelledEntries = findSession(msg)?.cancelChatMessage(msg.entryId) ?? [];
    const operatorEntries = cancelledEntries.filter((entry) => entry.origin === 'operator');
    replyApplied(ws, msg, 'chat-cancel-result', {
      id: msg.id,
      cancelledTexts: operatorEntries.map((entry) => entry.text),
      cancelledAttachments: operatorEntries.flatMap((entry) => entry.attachments),
    });
  }

  function handleAnswerApproval(msg: ClientMessageOf<'answer-approval'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT }, { alwaysSendError: true });
      return;
    }
    if (session.answerConversationApproval(msg.approvalRequestId, msg.answers)) {
      replySessionAction(ws, msg, { id: session.id, ok: true });
      return;
    }
    replySessionAction(ws, msg, { id: session.id, ok: false, error: 'That question was already answered or is no longer waiting.' }, { id: session.id, alwaysSendError: true });
  }

  function handleDecideApproval(msg: ClientMessageOf<'decide-approval'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT }, { alwaysSendError: true });
      return;
    }
    if (session.decideConversationApproval(msg.approvalRequestId, msg.decision, msg.message ?? null)) {
      replySessionAction(ws, msg, { id: session.id, ok: true });
      return;
    }
    replySessionAction(ws, msg, { id: session.id, ok: false, error: 'That permission prompt was already answered or is no longer waiting.' }, { id: session.id, alwaysSendError: true });
  }

  function handlePackSessionSend(msg: ClientMessageOf<'pack-session-send'>, ws: ControlSocket): void {
    if (!packLaunchers?.panelMaySend(msg.pack, msg.panelId)) {
      replyApplied(ws, msg, 'pack-session-send-result', { ok: false, error: `No approved panel ${msg.panelId} in pack ${msg.pack} lists sessions under acts` });
      return;
    }
    const session = findSession(msg);
    if (!session) {
      replyApplied(ws, msg, 'pack-session-send-result', { ok: false, error: `No live session ${msg.id}` });
      return;
    }
    const pasted = session.deliverOperatorText(msg.text);
    console.log(`[control] pack-session-send: ${msg.pack}/${msg.panelId} -> ${session.id} ok=${pasted.ok}`);
    replyApplied(ws, msg, 'pack-session-send-result', pasted.ok ? { ok: true, error: null } : { ok: false, error: pasted.reason ?? `${session.name} did not take the text` });
  }

  async function handleOpenIssueSession(msg: ClientMessageOf<'open-issue-session'>, ws: ControlSocket): Promise<void> {
    const refuse = (error: string) => replyApplied(ws, msg, 'add-session-result', { ok: false, error });
    if (!readGithubIssue) {
      refuse('Starting from a GitHub issue is unavailable on this host.');
      return;
    }
    const folderPath = msg.path.trim();
    if (!isExistingDirectory(folderPath)) {
      refuse(missingFolderError(folderPath));
      return;
    }
    const read = await readGithubIssue(folderPath, msg.issueNumber);
    if (!read.ok) {
      refuse(read.error);
      return;
    }
    const { issueNumber: _issueNumber, ...sessionFields } = { ...msg, ...dashboardPermissionFields(msg) };
    const request: AddSessionRequest = { ...sessionFields, type: 'add-session', name: deriveIssueSessionName(read.issue), path: folderPath };
    addSession(request, (outcome) => {
      if (outcome.ok) deliverIssuePrompt(outcome.sessionId, buildIssuePrompt(read.repo, read.issue));
      socketReply(ws, msg)(outcome);
    }, {});
  }

  function deliverIssuePrompt(sessionId: string, prompt: string): void {
    const session = sessions.get(sessionId);
    if (!session) {
      console.warn(`[control] Issue prompt dropped: session ${sessionId} is not loaded`);
      return;
    }
    const pasted = session.deliver(prompt, { when: 'ready', submit: false });
    if (!pasted.ok) console.warn(`[control] Issue prompt not sent to "${session.name}" (${pasted.reason})`);
  }

  function handleQuickSession(msg: ClientMessageOf<'quick-session'>, ws: ControlSocket): void {
    const source = findSession(msg);
    if (!source) {
      replyApplied(ws, msg, 'add-session-result', { ok: false, error: 'The session to copy no longer exists.' });
      return;
    }
    const plan = planQuickSession({
      live: source,
      project: config.projects.find((project) => project.id === source.id) ?? null,
      sessionNames: liveSessionNames(),
    });
    const request: AddSessionRequest = { type: 'add-session', requestId: msg.requestId, ...plan.request };
    addSession(request, socketReply(ws, msg), plan.runSettings);
  }

  function createAddedSession(msg: AddSessionRequest, reply: AddSessionReply, runSettings: RunSettings): void {
    const name = (msg.name || '').trim();
    const projectPath = (msg.path || '').trim();
    const repos = msg.repos;

    const requestedAgent = typeof msg.agent === 'string' ? msg.agent.trim() : '';

    const sessionAccount = resolveNewSessionAccount({
      accounts: config.agentAccounts ?? [],
      defaults: config.agentAccountDefaults ?? {},
      requestedAccountId: msg.accountId,
      agentId: requestedAgent || DEFAULT_AGENT_ID,
    });
    if ('refusal' in sessionAccount) {
      refuseAddSession(msg, reply, { error: sessionAccount.refusal });
      return;
    }
    const skipPerms = typeof msg.dangerouslySkipPermissions === 'boolean'
      ? msg.dangerouslySkipPermissions
      : machineSkipsPermissionsByDefault(config);
    const created = createProjectSession({
      name,
      path: projectPath,
      repos,
      agent: requestedAgent && requestedAgent !== DEFAULT_AGENT_ID ? requestedAgent : undefined,
      dangerouslySkipPermissions: skipPerms,
      saneYolo: skipPerms && msg.saneYolo === true,
      requireExistingPath: !repos,
      accountId: sessionAccount.accountId,
      runSettings: requestedRunSettings(msg, runSettings),
    });
    if (!created.ok) {
      refuseAddSession(msg, reply, { error: created.error });
      return;
    }
    sendFirstPrompt(created.project.id, msg.prompt);
    reply({ ok: true, sessionId: created.project.id });
    console.log(`[control] Added session via UI: ${created.project.name}${skipPerms ? ' (skip permissions)' : ' (permission prompts)'}`);
  }

  function sendFirstPrompt(sessionId: string, prompt: string | undefined) {
    const firstPrompt = prompt?.trim();
    if (!firstPrompt) return;
    const session = sessions.get(sessionId);
    if (!session) {
      console.warn(`[control] First prompt dropped: session ${sessionId} is not loaded`);
      return;
    }
    const pasted = session.deliver(firstPrompt, { when: 'ready', submit: true });
    if (!pasted.ok) console.warn(`[control] First prompt not sent to "${session.name}" (${pasted.reason})`);
  }

  function restartSession(msg: ClientMessageOf<'restart'> | ClientMessageOf<'force-restart'>, ws: ControlSocket, restart: (session: Session, options: { fresh: boolean; conversationId?: string }) => boolean): void {
    const sess = findSession(msg);
    if (!sess) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    const fresh = msg.fresh === true;
    const conversationId = fresh ? null : requestedConversationId(msg.conversationId);
    if (!conversationId) {
      restart(sess, { fresh });
      replySessionAction(ws, msg, { id: sess.id, ok: true });
      return;
    }
    const refusal = resumeConversationRefusal(sess, conversationId);
    if (refusal) {
      replySessionAction(ws, msg, { id: sess.id, ok: false, error: refusal }, { id: sess.id });
      return;
    }
    if (restart(sess, { fresh, conversationId })) persistResumeConversation(sess.id, conversationId);
    replySessionAction(ws, msg, { id: sess.id, ok: true });
  }

  function isShellRequest(msg: { agent?: string }): boolean {
    return typeof msg.agent === 'string' && msg.agent.trim() === SHELL_AGENT_ID;
  }

  function withShellDefaults(msg: AddSessionRequest): AddSessionRequest {
    if (!isShellRequest(msg)) return msg;
    return { ...msg, path: (msg.path || '').trim() || os.homedir() };
  }

  function shellAddSessionRefusal(msg: AddSessionRequest): AddSessionRefusal | null {
    if (!isShellRequest(msg)) return null;
    if (msg.repos) return { error: 'A shell session runs in one folder, so it cannot span a workspace.' };
    return null;
  }

  function requestedRunSettings(msg: AddSessionRequest, runSettings: RunSettings): RunSettings {
    const withSetup = msg.setup ? { ...runSettings, agentSetup: { ...msg.setup, instructions: '' } } : runSettings;
    const resumeSessionId = requestedConversationId(msg.resumeSessionId);
    if (!resumeSessionId) return withSetup;
    return { ...withSetup, resumeSessionId };
  }

  function addSessionResumeRefusal(msg: AddSessionRequest, agentId: string): AddSessionRefusal | null {
    const resumeSessionId = requestedConversationId(msg.resumeSessionId);
    if (!resumeSessionId) return null;
    const adapter = getAdapter(agentId);
    if (!adapter?.capabilities.resume) return { error: `A ${adapter?.label ?? agentId} session cannot resume a conversation` };
    if (!RESUME_ID_RE.test(resumeSessionId)) return { error: 'Invalid conversation id' };
    if (adapter.usageVendor !== 'claude') return null;
    const projectsDirs = projectDirCandidates(process.env, [], os.homedir());
    const sessionFolders = msg.repos ?? [(msg.path || '').trim()];
    const resumeTarget = resolveResumeTarget(
      { resumeSessionId, transcriptPath: null, projectsDirs, cwds: sessionFolders.filter(Boolean) },
      { existsSync: fs.existsSync, readdirSync: fs.readdirSync },
    );
    if (resumeTarget.resumeSessionId) return null;
    return { error: `No conversation ${resumeSessionId} was found under ${projectsDirs.join(', ')}` };
  }

  function addSessionSetupRefusal(setup: AddSessionRequest['setup'], agentId: string): AddSessionRefusal | null {
    if (!setup) return null;
    if (setup.agent !== agentId) return { error: `The model choice is for ${setup.agent}, but the session runs ${agentId}` };
    const providerRefusal = providerRefusalOf([setup]);
    if (providerRefusal !== null) return { error: providerRefusal };
    const unsafeValue = unsafeLaunchValueOf([setup]);
    if (unsafeValue !== null) return { error: `The model or option value "${unsafeValue}" reaches the agent's command line, so it may use only letters, digits and . _ : / [ ] -` };
    return null;
  }

  function addSessionRefusal(msg: AddSessionRequest): AddSessionRefusal | null {
    const name = (msg.name || '').trim();
    const projectPath = (msg.path || '').trim();
    if (!name || (!projectPath && !msg.repos)) return { error: 'Name and path are required' };
    if (!SESSION_NAME_PATTERN.test(name)) return { error: SESSION_NAME_RULE_TEXT };
    const requestedAgent = typeof msg.agent === 'string' ? msg.agent.trim() : '';
    if (msg.studio) {
      const driverDecision = decideSessionDriver({
        isStudio: true,
        agentId: requestedAgent || DEFAULT_AGENT_ID,
        acpAgents: config.acpAgents,
      });
      if (!driverDecision.ok) return { error: driverDecision.error };
    }
    if (!msg.studio && requestedAgent && !isKnownAgentId(requestedAgent)) return { error: `Unknown agent "${requestedAgent}"` };
    const resumeRefusal = addSessionResumeRefusal(msg, requestedAgent || DEFAULT_AGENT_ID);
    if (resumeRefusal) return resumeRefusal;
    const setupRefusal = addSessionSetupRefusal(msg.setup, requestedAgent || DEFAULT_AGENT_ID);
    if (setupRefusal) return setupRefusal;
    const missingRepo = msg.repos?.find((repoPath) => !isExistingDirectory(repoPath));
    if (missingRepo) return { error: missingFolderError(missingRepo) };
    if (msg.repos) return null;
    if (!isExistingDirectory(projectPath)) return { error: missingFolderError(projectPath) };
    return null;
  }

  function refuseAddSession(msg: AddSessionRequest, reply: AddSessionReply, refusal: AddSessionRefusal): void {
    console.warn(`[control] add-session refused: name=${sanitizeOneLine(msg.name, CLIENT_LOG_TEXT_MAX_CHARS)} path=${sanitizeOneLine(msg.path, CLIENT_LOG_TEXT_MAX_CHARS)}: ${refusal.error}`);
    reply({ ok: false, error: refusal.error });
  }

  const SNOOZE_REFUSAL_TEXT: Readonly<Record<SnoozeRefusal, string>> = {
    'in-progress': 'This session is already restarting or finishing. Snooze it once that settles.',
    'no-conversation': 'This session has no saved conversation to pick back up, so snoozing it would lose the conversation.',
    'has-children': "Close this session's child sessions before snoozing it.",
    'not-snoozable': 'Only a running or finished session can be snoozed.',
  };

  function handleSnoozeSession(msg: ClientMessageOf<'snooze-session'>, ws: ControlSocket): void {
    const sess = findSession(msg);
    if (!sess) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    if (agentSessions.get(sess.id) === sess) {
      replySessionAction(ws, msg, { id: sess.id, ok: false, error: 'This session is run by the agent or lane that started it, so it cannot be snoozed.' }, { id: sess.id });
      return;
    }
    const outcome = sess.snooze();
    if (!outcome.ok) {
      replySessionAction(ws, msg, { id: sess.id, ok: false, error: SNOOZE_REFUSAL_TEXT[outcome.reason] }, { id: sess.id });
      return;
    }
    replySessionAction(ws, msg, { id: sess.id, ok: true });
  }

  function handleStartSession(msg: ClientMessageOf<'start-session'>, ws: ControlSocket): void {
    const sess = findSession(msg);
    if (!sess) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    if (agentSessions.get(sess.id) === sess) {
      replySessionAction(ws, msg, { id: sess.id, ok: false, error: 'This session is started by the agent that spawned it' }, { id: sess.id });
      return;
    }
    if (sess.state === STATES.DORMANT) sess.start();
    replySessionAction(ws, msg, { id: sess.id, ok: true });
  }

  const lastRemovalRefusalBySessionId = new Map<string, string>();

  function refuseRemoval(error: string, keptPaths?: KeptWorkPath[]): RemovalRefusal {
    return keptPaths ? { ok: false, error, canDiscardWork: true, keptPaths } : { ok: false, error, canDiscardWork: true };
  }

  function keptWorkRefusal(sess: Session, firstKept: KeptWorkPath, otherKeptCount: number, keptPaths: KeptWorkPath[]): RemovalRefusal {
    const more = otherKeptCount > 0 ? ` and ${otherKeptCount} more` : '';
    return refuseRemoval(`"${sess.name}" has work not saved in ${firstKept.path} (${firstKept.reason})${more}. Removing it deletes that work.`, keptPaths);
  }

  async function findLocalRemovalRefusal(sess: Session, confirmedKeptPaths: ReadonlySet<string>): Promise<RemovalRefusal | null> {
    const keptPaths = await sess.hasWorkspaceMembers() ? await sess.findWorkspaceKeptWork() : [];
    const branchParentId = branchParentIdOf(sess.parent);
    if (branchParentId !== null && !(await isBranchWorkLanded(sess))) return refuseRemoval(`"${sess.name}" has uncommitted changes or commits not landed on the integration branch of its repo. Closing it deletes them.`);
    if (branchParentId === null && !sess.isWorkspace && await sess.hasUnmergedWork()) {
      const checkoutWork = keptPaths.length > 0 ? ` Its checkouts also hold work not saved: ${keptPaths.map((kept) => kept.path).join(', ')}.` : '';
      return refuseRemoval(`"${sess.name}" has uncommitted changes or commits not merged into its base branch. Removing it deletes them.${checkoutWork}`, keptPaths.length > 0 ? keptPaths : undefined);
    }
    const [firstUnconfirmedKept, ...otherUnconfirmedKept] = keptPaths.filter((kept) => !confirmedKeptPaths.has(kept.path));
    if (firstUnconfirmedKept) return keptWorkRefusal(sess, firstUnconfirmedKept, otherUnconfirmedKept.length, keptPaths);
    if (sess.state === STATES.RUNNING) return refuseRemoval(`"${sess.name}" is working. Removing it stops the agent mid-task.`);
    if (sess.state === STATES.WAITING) return refuseRemoval(`"${sess.name}" is waiting for your input. Removing it stops the agent mid-task.`);
    return null;
  }

  async function removeSession(msg: ClientMessageOf<'remove-session'>): Promise<SessionRemoval> {
    const sess = findSession(msg);
    if (!sess) return { ok: false, error: 'Session not found' };
    const isDiscardingWork = msg.discardWork === true;
    const isDiscardingWorkspaceWork = isDiscardingWork && await sess.hasWorkspaceMembers();
    if (isDiscardingWorkspaceWork) sess.killSession();

    const refusal = await findLocalRemovalRefusal(sess, new Set(isDiscardingWorkspaceWork ? msg.confirmedKeptPaths ?? [] : []));
    const isRefusalConfirmed = isDiscardingWork && refusal?.error === lastRemovalRefusalBySessionId.get(sess.id);
    if (refusal && !isRefusalConfirmed) {
      lastRemovalRefusalBySessionId.set(sess.id, refusal.error);
      return refusal;
    }
    if (msg.checkOnly === true) return { ok: true };

    if (agentSessions.get(sess.id) === sess) {
      if (isDiscardingWork) markChildWorktreeDiscard?.(sess.id);
      if (isDiscardingWorkspaceWork) sess.confirmWorkspaceWorkDiscard();
      lastRemovalRefusalBySessionId.delete(sess.id);
      sess.destroy();
      console.log(`[control] Removed spawned session via UI: ${sess.name}`);
      return { ok: true };
    }

    const freshConfig = configStore.save(cfg => {
      cfg.projects = cfg.projects.filter(p => p.id !== sess.id);
    });
    if (!freshConfig) return { ok: false, error: `Could not save the removal of session "${sess.name}"` };
    if (isDiscardingWorkspaceWork) sess.confirmWorkspaceWorkDiscard();
    lastRemovalRefusalBySessionId.delete(sess.id);
    applyConfigReload(freshConfig);
    console.log(`[control] Removed session via UI: ${sess.name}`);
    return { ok: true };
  }

  async function handleRemoveSession(msg: ClientMessageOf<'remove-session'>, ws: ControlSocket): Promise<void> {
    const removal = await removeSession(msg);
    replyApplied(ws, msg, 'remove-session-result', removal.ok ? { ok: true, error: null } : removal);
    if (!removal.ok && !msg.requestId) sendError(ws, removal.error);
  }

  async function discardSession(id: string): Promise<SessionRemoval> {
    const removal = await removeSession({ type: 'remove-session', id, discardWork: true });
    if (removal.ok || !removal.canDiscardWork) return removal;
    return removeSession({ type: 'remove-session', id, discardWork: true, confirmedKeptPaths: removal.keptPaths?.map((kept) => kept.path) });
  }

  function removeExitedSession(id: string): void {
    void removeSession({ type: 'remove-session', id }).then((removal) => {
      if (removal.ok) return;
      const sess = sessions.get(id);
      if (removal.canDiscardWork && sess) {
        broadcastControl({ type: 'session-close-confirm', id, mergeStatus: sess.mergeStatus });
        return;
      }
      console.warn(`[control] Could not remove session ${id} after its agent quit: ${removal.error}`);
    });
  }

  function handleRenameSession(msg: ClientMessageOf<'rename-session'>, ws: ControlSocket): void {
    const sess = findSession(msg);
    const newName = (msg.newName || '').trim();

    if (!sess || !newName) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: 'That session no longer exists or the new name was empty. Reload the page, then rename again with a name.' });
      return;
    }

    if (sess.ephemeral) {
      replySessionAction(ws, msg, { id: sess.id, ok: false, error: 'Glimmervoid manages this session itself, so it cannot be renamed.' }, { id: sess.id });
      return;
    }

    if (!SESSION_NAME_PATTERN.test(newName)) {
      replySessionAction(ws, msg, { id: sess.id, ok: false, error: `${SESSION_NAME_RULE_TEXT}. Pick another name.` }, { id: sess.id });
      return;
    }

    for (const [, other] of sessions) {
      if (other !== sess && other.name === newName) {
        replySessionAction(ws, msg, { id: sess.id, ok: false, error: `A session named "${newName}" already exists. Pick another name.` }, { id: sess.id });
        return;
      }
    }

    if (sess.name === newName) {
      replySessionAction(ws, msg, { id: sess.id, ok: true });
      return;
    }

    const freshConfig = configStore.save(cfg => {
      const project = cfg.projects.find(p => p.id === sess.id);
      if (project) project.name = newName;
    });
    if (!freshConfig) {
      replySessionAction(ws, msg, { id: sess.id, ok: false, error: `Could not save session "${sess.name}"` }, { id: sess.id });
      return;
    }
    applyConfigReload(freshConfig);
    replySessionAction(ws, msg, { id: sess.id, ok: true });
  }

  function handleGetWorkspaceRepos(msg: ClientMessageOf<'get-workspace-repos'>, ws: ControlSocket): void {
    const project = findConfiguredProject(msg.id);
    if (!project?.repos) {
      replyTo(ws, msg, 'workspace-repos', { id: msg.id, ok: false, repos: [], error: 'This session is not a workspace' });
      return;
    }
    replyTo(ws, msg, 'workspace-repos', { id: msg.id, ok: true, repos: project.repos, error: null });
  }

  async function findDroppedMemberWithUncommittedWork(workspaceFolder: string, droppedRepoPaths: string[]): Promise<string | null> {
    for (const repoPath of droppedRepoPaths) {
      const memberName = path.basename(path.resolve(repoPath));
      const memberDir = path.join(workspaceFolder, memberName);
      const memberExists = await fs.promises.stat(memberDir).then(() => true, () => false);
      if (!memberExists) continue;
      const memberStatus = await runGit(['--no-optional-locks', 'status', '--porcelain'], { cwd: memberDir });
      if (!memberStatus.ok) throw memberStatus.error;
      if (memberStatus.out !== '') return memberName;
    }
    return null;
  }

  async function handleSetWorkspaceRepos(msg: ClientMessageOf<'set-workspace-repos'>, ws: ControlSocket): Promise<void> {
    const reply = (error: string | null) => replyApplied(ws, msg, 'set-workspace-repos-result', { id: msg.id, ok: error === null, error });
    const project = findConfiguredProject(msg.id);
    const session = sessions.get(msg.id);
    if (!project?.repos || !session) {
      reply('This session is not a workspace');
      return;
    }
    const missingRepo = msg.repos.find((repoPath) => !isExistingDirectory(repoPath));
    if (missingRepo) {
      reply(missingFolderError(missingRepo));
      return;
    }
    const planned = planWorkspaceMembers({ folder: project.path, sessionId: project.id, repoPaths: msg.repos });
    if (!planned.ok) {
      reply(planned.error);
      return;
    }
    const nextRepos = planned.plan.members.map((member) => member.repoPath);
    try {
      const dirtyMemberName = await findDroppedMemberWithUncommittedWork(project.path, listDroppedRepoPaths(project.repos, nextRepos));
      if (dirtyMemberName) {
        reply(`${dirtyMemberName} has uncommitted changes. Commit or discard them before removing it from the workspace.`);
        return;
      }
    } catch (error) {
      reply(`Could not check the workspace for uncommitted changes: ${errorMessage(error)}`);
      return;
    }
    const freshConfig = configStore.save((cfg) => {
      const configured = cfg.projects.find((entry) => entry.id === project.id);
      if (!configured) return ABORT_CONFIG_SAVE;
      configured.repos = nextRepos;
      return undefined;
    });
    if (!freshConfig) {
      reply(`Could not save session "${project.name}"`);
      return;
    }
    applyConfigReload(freshConfig);
    console.log(`[control] Workspace repositories updated via UI: ${project.name} (${nextRepos.length} repos)`);
    reply(null);
  }

  async function switchSessionAccount(msg: ClientMessageOf<'switch-session-account'>): Promise<{ error: string; needsSignIn?: boolean } | null> {
    const session = findSession(msg);
    const project = config.projects.find((entry) => entry.id === session?.id);
    if (!session || !project) return { error: SESSION_GONE_TEXT };
    if (session.ephemeral) return { error: 'This session cannot switch accounts.' };
    const plan = resolveNewSessionAccount({ accounts: config.agentAccounts ?? [], defaults: {}, requestedAccountId: msg.accountId, agentId: session.agentId });
    if ('refusal' in plan) return { error: plan.refusal };
    if (plan.accountId === (project.accountId ?? null)) return null;
    const adapter = getAdapter(session.agentId);
    if (plan.accountId !== null && !canRunUnderAccount(adapter)) return { error: `${adapter?.label ?? session.agentId} sessions cannot run under an added account yet.` };
    const signInRefusal = await agentAccounts?.signInRefusal(session.agentId, plan.accountId) ?? null;
    if (signInRefusal) return signInRefusal;
    if (sessions.get(session.id) !== session) return { error: SESSION_GONE_TEXT };
    let savedRefusal: string | null = null;
    const freshConfig = configStore.save((cfg) => {
      const configured = cfg.projects.find((entry) => entry.id === session.id);
      if (!configured) return ABORT_CONFIG_SAVE;
      const savedPlan = resolveNewSessionAccount({ accounts: cfg.agentAccounts ?? [], defaults: {}, requestedAccountId: plan.accountId, agentId: session.agentId });
      if ('refusal' in savedPlan) {
        savedRefusal = savedPlan.refusal;
        return ABORT_CONFIG_SAVE;
      }
      if (savedPlan.accountId === null) delete configured.accountId;
      if (savedPlan.accountId !== null) configured.accountId = savedPlan.accountId;
      return undefined;
    });
    if (savedRefusal !== null) return { error: savedRefusal };
    if (!freshConfig) return { error: 'Could not write config.json' };
    applyConfigReload(freshConfig);
    session.announceAccountChange();
    if (KILLABLE_STATES.includes(session.state)) session.forceRestart();
    return null;
  }

  function switchSessionAgent(msg: ClientMessageOf<'switch-session-agent'>): string | null {
    const session = findSession(msg);
    const project = config.projects.find((entry) => entry.id === session?.id);
    if (!session || !project) return SESSION_GONE_TEXT;
    if (session.ephemeral || !session.isStudioMain) return 'Only the Studio Orchestrator can switch agents here.';
    const requestedAgent = msg.agent.trim();
    const initialDecision = decideSessionDriver({ isStudio: true, agentId: requestedAgent, acpAgents: config.acpAgents });
    if (!initialDecision.ok) return initialDecision.error;
    let savedRefusal: string | null = null;
    const freshConfig = configStore.save((cfg) => {
      const configured = cfg.projects.find((entry) => entry.id === session.id);
      if (!configured) return ABORT_CONFIG_SAVE;
      const savedDecision = decideSessionDriver({ isStudio: true, agentId: requestedAgent, acpAgents: cfg.acpAgents });
      if (!savedDecision.ok) {
        savedRefusal = savedDecision.error;
        return ABORT_CONFIG_SAVE;
      }
      configured.agent = requestedAgent;
      configured.driverKind = 'acp';
      delete configured.accountId;
      delete configured.agentSetup;
      delete configured.resumeSessionId;
      delete configured.acpMigrationFreshFallback;
      delete configured.acpMigrationBlockedNoted;
      return undefined;
    });
    if (savedRefusal !== null) return savedRefusal;
    if (!freshConfig) return 'Could not write config.json';
    applyConfigReload(freshConfig);
    const updated = sessions.get(session.id);
    if (updated && updated.state === STATES.DORMANT) void updated.start();
    return null;
  }

  function handleSwitchSessionAgent(msg: ClientMessageOf<'switch-session-agent'>, ws: ControlSocket): void {
    const refusal = switchSessionAgent(msg);
    replyApplied(ws, msg, 'switch-session-agent-result', { id: msg.id, ok: refusal === null, ...(refusal === null ? {} : { error: refusal }) });
  }

  function switchSessionModel(msg: ClientMessageOf<'switch-session-model'>): string | null {
    const session = findSession(msg);
    const project = config.projects.find((entry) => entry.id === session?.id);
    if (!session || !project) return SESSION_GONE_TEXT;
    if (session.ephemeral) return 'This session cannot switch models.';
    const setupRefusal = addSessionSetupRefusal(msg.setup, session.agentId);
    if (setupRefusal) return setupRefusal.error;
    if (!BETWEEN_TURN_STATES.includes(session.state) || session.isDeliveryInFlight()) return 'The agent is mid-turn. Switch the model once it finishes.';
    const conversationId = session.resumeSessionId;
    const freshConfig = configStore.save((cfg) => {
      const configured = cfg.projects.find((entry) => entry.id === session.id);
      if (!configured) return ABORT_CONFIG_SAVE;
      configured.agentSetup = { ...msg.setup, instructions: configured.agentSetup?.instructions ?? '' };
      if (conversationId) configured.resumeSessionId = conversationId;
      return undefined;
    });
    if (!freshConfig) return 'Could not write config.json';
    applyConfigReload(freshConfig);
    return null;
  }

  function handleSwitchSessionModel(msg: ClientMessageOf<'switch-session-model'>, ws: ControlSocket): void {
    const refusal = switchSessionModel(msg);
    replyApplied(ws, msg, 'switch-session-model-result', { id: msg.id, ok: refusal === null, ...(refusal === null ? {} : { error: refusal }) });
  }

  async function handleSwitchSessionAccount(msg: ClientMessageOf<'switch-session-account'>, ws: ControlSocket): Promise<void> {
    const refusal = await switchSessionAccount(msg);
    replyApplied(ws, msg, 'switch-session-account-result', { id: msg.id, ok: refusal === null, ...(refusal ?? {}) });
  }

  function handlePlanDecision(msg: ClientMessageOf<'plan-decision'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    const outcome = session.decidePlan(msg.decision, msg.feedback ?? null);
    if (!outcome.ok) {
      replySessionAction(ws, msg, { id: session.id, ok: false, error: `The plan decision was not applied: ${outcome.reason}.` }, { id: session.id });
      return;
    }
    if (msg.decision === 'terminal') {
      replySessionAction(ws, msg, { id: session.id, ok: true });
      return;
    }
    const followUp = planDecisionFollowUpText({ agentId: session.agentId, isHeld: outcome.isHeld, decision: msg.decision, feedback: session.planGate?.feedback ?? null });
    if (followUp === null) {
      replySessionAction(ws, msg, { id: session.id, ok: true });
      return;
    }
    if (!outcome.isHeld) {
      typePlanFollowUp(session, followUp, ws);
      replySessionAction(ws, msg, { id: session.id, ok: true });
      return;
    }
    const typeOnceThePlanDialogCloses = ({ event, payload }: { event: string; payload: Record<string, unknown> }) => {
      const step = heldFollowUpStepAfterHook(event, payload);
      if (step === 'wait') return;
      session.off('hook-event', typeOnceThePlanDialogCloses);
      if (step === 'deliver') typePlanFollowUp(session, followUp, ws);
    };
    session.on('hook-event', typeOnceThePlanDialogCloses);
    replySessionAction(ws, msg, { id: session.id, ok: true });
  }

  function typePlanFollowUp(session: Session, followUp: string, ws: ControlSocket): void {
    const delivery = session.deliver(followUp, { when: 'ready', submit: true });
    if (!delivery.ok) sendError(ws, `The plan decision could not be typed into the session: ${delivery.reason}.`, { id: session.id });
  }

  function handleSetSessionQuestionManager(msg: ClientMessageOf<'set-session-question-manager'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    if (session.isQuestionManagerOn === null) {
      replySessionAction(ws, msg, { id: session.id, ok: false, error: 'The question manager cannot answer for this session.' }, { id: session.id });
      return;
    }
    session.setQuestionManagerOn(msg.isOn);
    replySessionAction(ws, msg, { id: session.id, ok: true });
  }

  function handleSetSessionTitle(msg: ClientMessageOf<'set-session-title'>, ws: ControlSocket): void {
    const session = findSession(msg);
    const parsedTitle = TaskTitle.safeParse(msg.title);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    if (!parsedTitle.success) {
      replySessionAction(ws, msg, { id: session.id, ok: false, error: `The task was not set: it must be at most ${TASK_TITLE_MAX_LENGTH} characters with no control characters. Shorten it and set it again.` }, { id: session.id });
      return;
    }
    if (session.ephemeral) {
      replySessionAction(ws, msg, { id: session.id, ok: false, error: 'Glimmervoid manages this session itself, so it cannot have a custom task.' }, { id: session.id });
      return;
    }
    const freshConfig = configStore.save(config => {
      const project = config.projects.find(project => project.id === session.id);
      if (!project) return;
      if (!parsedTitle.data) {
        delete project.customTitle;
        return;
      }
      project.customTitle = parsedTitle.data;
    });
    if (!freshConfig) {
      replySessionAction(ws, msg, { id: session.id, ok: false, error: `Could not save session "${session.name}"` }, { id: session.id });
      return;
    }
    applyConfigReload(freshConfig);
    replySessionAction(ws, msg, { id: session.id, ok: true });
  }

  function handleLinkSessionPr(msg: ClientMessageOf<'link-session-pr'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: 'Session not found' }, { id: msg.id });
      return;
    }
    const link = manualPrLink(msg.key, (typeof getMyPrsStatus === 'function' ? getMyPrsStatus() : null)?.prs ?? [], clock.nowMs());
    if (!link) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: `Not a GitHub pull request: ${msg.key}` }, { id: msg.id });
      return;
    }
    session.linkPrManually(link);
    replySessionAction(ws, msg, { id: session.id, ok: true });
  }

  function handleUnlinkSessionPr(msg: ClientMessageOf<'unlink-session-pr'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: 'Session not found' }, { id: msg.id });
      return;
    }
    session.unlinkPr(msg.key);
    replySessionAction(ws, msg, { id: session.id, ok: true });
  }

  async function handleCancelWake(msg: ClientMessageOf<'cancel-wake'>, ws: ControlSocket): Promise<void> {
    if (!sessionWakes) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: 'Wakes are not available on this host.' }, { id: msg.id });
      return;
    }
    const refusal = await sessionWakes.cancelForOperator(msg.id, msg.wake);
    replySessionAction(ws, msg, { id: msg.id, ok: !refusal, error: refusal }, { id: msg.id });
  }

  async function wakeAtLimitReset(msg: ClientMessageOf<'wake-at-limit-reset'>): Promise<string | null> {
    const session = findSession(msg);
    if (!session) return SESSION_GONE_TEXT;
    if (!sessionWakes) return 'Wakes are not available on this host.';
    const usageLimit = session._usageLimit;
    if (!usageLimit || usageLimit.resetsAtMs <= clock.nowMs()) return NO_LIMIT_TO_WAIT_ON_TEXT;
    return sessionWakes.scheduleAtLimitReset(session, usageLimit.resetsAtMs, LIMIT_RESET_WAKE_TEXT);
  }

  async function handleWakeAtLimitReset(msg: ClientMessageOf<'wake-at-limit-reset'>, ws: ControlSocket): Promise<void> {
    const refusal = await wakeAtLimitReset(msg);
    replyApplied(ws, msg, 'wake-at-limit-reset-result', { id: msg.id, ok: refusal === null, ...(refusal === null ? {} : { error: refusal }) });
  }

  function sessionWakeFrames() {
    return (sessionWakes?.pendingWakesBySession() ?? []).map(({ sessionId, wakes }) => ({ type: 'session-wakes', id: sessionId, wakes }));
  }

  async function handleListConversations(msg: ClientMessageOf<'list-conversations'>, ws: ControlSocket): Promise<void> {
    const sess = findSession(msg);
    if (!sess) {
      ws.send(JSON.stringify({ type: 'conversations', requestId: msg.requestId || null, id: msg.id || null, conversations: [], error: 'Session not found' }));
      return;
    }
    let conversations: unknown[] = [];
    try {
      conversations = await listRepoConversations({
        repoPath: sess.path,
        projectsDir: conversationProjectsDir,
        git: conversationGit,
        fsMod: conversationFs,
      });
    } catch (err) {
      ws.send(JSON.stringify({ type: 'conversations', requestId: msg.requestId || null, id: sess.id, conversations: [], error: errorMessage(err) }));
      return;
    }
    ws.send(JSON.stringify({
      type: 'conversations',
      requestId: msg.requestId || null,
      id: sess.id,
      current: sess.resumeSessionId || null,
      conversations,
    }));
  }

  function resumeConversationRefusal(sess: Session, conversationId: string | null): string | null {
    if (sess.ephemeral) return 'This session cannot resume a conversation';
    if (conversationId && !RESUME_ID_RE.test(conversationId)) return 'Invalid conversation id';
    const holder = conversationId ? [...sessions.values()].find((other) => other !== sess && other.resumeSessionId === conversationId) : undefined;
    if (holder) return `That conversation belongs to the session "${holder.name}"; restart that session instead, or pick another conversation.`;
    return null;
  }

  function persistResumeConversation(sessionId: string, conversationId: string | null): void {
    const freshConfig = configStore.save(cfg => {
      const project = cfg.projects.find(p => p.id === sessionId);
      if (!project) return;
      if (!conversationId) {
        delete project.resumeSessionId;
        return;
      }
      project.resumeSessionId = conversationId;
    });
    if (freshConfig) applyConfigReload(freshConfig);
  }

  function requestedConversationId(conversationId: unknown): string | null {
    const trimmed = typeof conversationId === 'string' ? conversationId.trim() : '';
    return trimmed || null;
  }

  function handleResumeConversation(msg: ClientMessageOf<'resume-conversation'>, ws: ControlSocket): void {
    const sess = findSession(msg);
    if (!sess) {
      replyApplied(ws, msg, 'resume-conversation-ack', { id: msg.id, ok: false, error: 'Session not found' });
      if (!msg.requestId) sendError(ws, 'Session not found');
      return;
    }
    const conversationId = requestedConversationId(msg.conversationId);
    const refusal = resumeConversationRefusal(sess, conversationId);
    if (refusal) {
      replyApplied(ws, msg, 'resume-conversation-ack', { id: sess.id, ok: false, error: refusal });
      if (!msg.requestId) sendError(ws, refusal);
      return;
    }

    persistResumeConversation(sess.id, conversationId);

    const live = sessions.get(sess.id) || sess;
    live.setResumeConversation(conversationId);

    replyApplied(ws, msg, 'resume-conversation-ack', { id: live.id, resumeSessionId: conversationId, ok: true });
    console.log(`[control] resume-conversation: id=${live.id} -> ${conversationId || '(cleared)'}`);
  }

  function handleChatStop(msg: ClientMessageOf<'chat-stop'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    session.stopFromChat(msg.entryId);
    replySessionAction(ws, msg, { id: session.id, ok: true });
  }

  function handleKillSession(msg: ClientMessageOf<'kill'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    session.killSession();
    replySessionAction(ws, msg, { id: session.id, ok: true });
  }

  function handleDismissSession(msg: ClientMessageOf<'dismiss'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    if (msg.expectedState !== undefined && session.state !== msg.expectedState) {
      replySessionAction(ws, msg, { id: session.id, ok: true });
      return;
    }
    session.dismiss();
    replySessionAction(ws, msg, { id: session.id, ok: true });
  }

  function handleManagerSeen(msg: ClientMessageOf<'manager-seen'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    session.markManagerDecisionsSeen(msg.throughSeq);
    replySessionAction(ws, msg, { id: session.id, ok: true });
  }

  const handlers = {
    'add-session': handleAddSession,
    'list-start-picks': handleListStartPicks,
    'quick-session': handleQuickSession,
    'pack-launch': handlePackLaunch,
    'open-issue-session': handleOpenIssueSession,
    'pack-session-start': handlePackSessionStart,
    'pack-session-send': handlePackSessionSend,
    'list-conversations': handleListConversations,
    'resume-conversation': handleResumeConversation,
    'remove-session': handleRemoveSession,
    'rename-session': handleRenameSession,
    'get-workspace-repos': handleGetWorkspaceRepos,
    'set-workspace-repos': handleSetWorkspaceRepos,
    'set-session-title': handleSetSessionTitle,
    'set-session-question-manager': handleSetSessionQuestionManager,
    'plan-decision': handlePlanDecision,
    'answer-approval': handleAnswerApproval,
    'decide-approval': handleDecideApproval,
    'chat-send': handleChatSend,
    'sign-in-start': handleSignInStart,
    'chat-cancel': handleChatCancel,
    'chat-stop': handleChatStop,
    'switch-session-account': handleSwitchSessionAccount,
    'switch-session-agent': handleSwitchSessionAgent,
    'switch-session-model': handleSwitchSessionModel,
    'link-session-pr': handleLinkSessionPr,
    'unlink-session-pr': handleUnlinkSessionPr,
    'cancel-wake': handleCancelWake,
    'wake-at-limit-reset': handleWakeAtLimitReset,
    'kill': handleKillSession,
    'start-session': handleStartSession,
    'snooze-session': handleSnoozeSession,
    'restart': (msg: ClientMessageOf<'restart'>, ws: ControlSocket) => restartSession(msg, ws, (s, options) => s.restart(options)),
    'force-restart': (msg: ClientMessageOf<'force-restart'>, ws: ControlSocket) => restartSession(msg, ws, (s, options) => s.forceRestart(options)),
    'dismiss': handleDismissSession,
    'secret-decision': handleSecretDecision,
    'secret-revoke': handleSecretRevoke,
    'age-file-remove': handleAgeFileRemove,
    'secret-source-test': handleSecretSourceTest,
    'manager-seen': handleManagerSeen,
  } satisfies ControlHandlerTable;

  const invalidReplies = {
    'list-conversations': (msg, requestId, message) => ({ type: 'conversations', requestId, id: typeof msg?.id === 'string' ? msg.id : null, conversations: [], error: message }),
    'resume-conversation': (msg, requestId, message) => ({ type: 'resume-conversation-ack', requestId, id: typeof msg?.id === 'string' ? msg.id : undefined, ok: false, error: message }),
    'add-session': (_msg, requestId, message) => ({ type: 'add-session-result', requestId, ok: false, error: message }),
    'quick-session': (_msg, requestId, message) => ({ type: 'add-session-result', requestId, ok: false, error: message }),
    'pack-launch': (_msg, requestId, message) => ({ type: 'add-session-result', requestId, ok: false, error: message }),
    'open-issue-session': (_msg, requestId, message) => ({ type: 'add-session-result', requestId, ok: false, error: message }),
    'pack-session-start': (_msg, requestId, message) => ({ type: 'add-session-result', requestId, ok: false, error: message }),
    'pack-session-send': (_msg, requestId, message) => ({ type: 'pack-session-send-result', requestId, ok: false, error: message }),
    'remove-session': (_msg, requestId, message) => ({ type: 'remove-session-result', requestId, ok: false, error: message }),
    'switch-session-account': (msg, requestId, message) => ({ type: 'switch-session-account-result', requestId, id: typeof msg?.id === 'string' ? msg.id : '', ok: false, error: message }),
    'switch-session-agent': (msg, requestId, message) => ({ type: 'switch-session-agent-result', requestId, id: typeof msg?.id === 'string' ? msg.id : '', ok: false, error: message }),
    'switch-session-model': (msg, requestId, message) => ({ type: 'switch-session-model-result', requestId, id: typeof msg?.id === 'string' ? msg.id : '', ok: false, error: message }),
    'secret-decision': (msg, requestId) => ({ type: 'session-action-result', requestId, ...(typeof msg?.id === 'string' ? { id: msg.id } : {}), ok: false, error: UNREADABLE_SECRET_DECISION_TEXT }),
    'secret-source-test': (_msg, requestId, message) => ({ type: 'secret-source-test-result', requestId, ok: false, message, detail: '' }),
  } satisfies InvalidReplyTable;

  packLaunchers?.attachSessionStarter(startSession);
  return { handlers, invalidReplies, connectFrames: sessionWakeFrames, removeExitedSession, discardSession, closeSession: (id: string) => removeSession({ type: 'remove-session', id }) };
}

export { createSessionHandlers };
export type { DiscardSession };
