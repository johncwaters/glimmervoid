import fs from 'node:fs';
import { heldFollowUpStepAfterHook, planDecisionFollowUpText } from '../../../session/core/plan-gate-core.ts';
import os from 'node:os';
import path from 'node:path';
import { SHELL_AGENT_ID } from '../../../shared/contracts/index.ts';
import { unsafeLaunchValueOf } from '../../../shared/agent-models-core.ts';
import type { ClientMessageOf } from '../../../shared/contracts/index.ts';
import { CLIENT_LOG_TEXT_MAX_CHARS } from '../../../shared/contracts/control-messages.ts';
import type { KeptWorkPath } from '../../../shared/contracts/control-messages.ts';
import { SESSION_NAME_PATTERN, SESSION_NAME_RULE_TEXT, TASK_TITLE_MAX_LENGTH, TaskTitle } from '../../../shared/contracts/session.ts';
import { BETWEEN_TURN_STATES, KILLABLE_STATES, STATES } from '../../../shared/states.ts';
import { errorMessage } from '../../../shared/text.ts';
import { DEFAULT_AGENT_ID, canRunUnderAccount, getAdapter, isKnownAgentId } from '../../../session/adapters/index.ts';
import { resolveNewSessionAccount } from '../../../session/core/agent-account-core.ts';
import { RESUME_ID_RE } from '../../../session/core/auto-resume.ts';
import { claudeProjectsDir, listCodexRepoConversations, listRepoConversations } from '../../../session/core/conversation-history.ts';
import { codexRolloutRoots } from '../../../session/adapters/codex.ts';
import { planQuickSession } from '../../session/core/quick-session-core.ts';
import { startToRemember, withRememberedStart } from '../../core/start-picks-request-core.ts';
import { emptyStartPicks } from '../../../shared/start-picks-core.ts';
import { currentAgentModelCatalog } from '../../agent-models/agent-models.ts';
import { manualPrLink } from '../../../session/core/session-pr-links-core.ts';
import { listDroppedRepoPaths, planWorkspaceMembers } from '../../../session/core/workspace-core.ts';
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
import { conversationHolderRefusal, conversationResumeRefusal } from '../../session/conversation-resume.ts';
import type { ControlContext, MutatingControlMessage } from '../control-context.ts';
import { createFinishedRuns } from '../finished-run.ts';
import { SESSION_GONE_TEXT, isExistingDirectory, missingFolderError, replyTo, sendError } from '../control-context.ts';
import type { ControlHandlerGroup, ControlHandlerTable, InvalidReplyTable } from '../core/control-dispatch-core.ts';
import { clock } from '../../../shared/clock.ts';
import { buildIssuePrompt, deriveIssueSessionName } from '../../github/core/github-issue-prompt-core.ts';
import { createSessionTransferHandlers } from './session-transfer.ts';
import { needsExistingProjectFolder, preCloneAccountRefusal, prepareCloneAddSession } from './clone-add-session.ts';

const PROMPT_GONE_TEXT = 'That prompt is no longer open. Look at the terminal and answer it by hand.';
const UNREADABLE_SECRET_DECISION_TEXT = 'The server could not read this answer. A value may be too long to save.';

type AddSessionRefusal = { error: string };
type AddSessionOutcome = { ok: true; sessionId: string } | { ok: false; error: string };
type AddSessionReply = (outcome: AddSessionOutcome) => void;
type HeadlessAddSession = Pick<AddSessionRequest, 'name' | 'path'> & Partial<AddSessionRequest>;
type AddSessionRequest = ClientMessageOf<'add-session'>;
type RunSettings = Partial<ProjectEntry>;
type RemovalRefusal = { ok: false; error: string; canDiscardWork?: boolean; keptPaths?: KeptWorkPath[] };
type SessionRemoval = { ok: true } | RemovalRefusal;

const CONVERSATION_HISTORY_GIT_TIMEOUT_MS = 20000;

async function runGitForConversationHistory(args: string[], cwd: string): Promise<string> {
  const result = await runGit(args, { cwd, timeoutMs: CONVERSATION_HISTORY_GIT_TIMEOUT_MS, trim: false });
  if (!result.ok) throw result.error;
  return result.out;
}

function saveModelPick(projects: readonly ProjectEntry[], session: Session, pickedSetup: ClientMessageOf<'switch-session-model'>['setup']): typeof ABORT_CONFIG_SAVE | undefined {
  const configured = projects.find((entry) => entry.id === session.id);
  if (!configured) return ABORT_CONFIG_SAVE;
  configured.agentSetup = { ...pickedSetup, instructions: configured.agentSetup?.instructions ?? '' };
  if (session.resumeSessionId) configured.resumeSessionId = session.resumeSessionId;
  return undefined;
}

interface SessionHandlerGroup extends ControlHandlerGroup {
  removeExitedSession(id: string): void;
}

function createSessionHandlers(context: ControlContext, deps: ControlHandlerDeps): SessionHandlerGroup {
  const { sessions, agentSessions, findSession, liveSessionNames, findConfiguredProject, createProjectSession, replyApplied } = context;
  const {
    markChildWorktreeDiscard = null, listAllSessions,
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
    legacyError?: { id?: string },
  ): void {
    const error = outcome.error ?? null;
    replyApplied(ws, msg, 'session-action-result', { ...(outcome.id ? { id: outcome.id } : {}), ok: outcome.ok, error });
    if (outcome.ok || !error) return;
    if (typeof msg.requestId !== 'string' || msg.requestId.length === 0) {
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

  async function handleAgeFileUpdate(msg: ClientMessageOf<'age-file-update'>, ws: ControlSocket): Promise<void> {
    if (!secrets) {
      replySessionAction(ws, msg, { ok: false, error: 'Secret approvals are unavailable on this host.' });
      return;
    }
    const refusal = await secrets.updateAgeFileValue(msg);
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
    const prepared = await prepareCloneAddSession(request, deps.cloneJobs ?? null);
    if (!prepared.ok) { refuseAddSession(request, socketReply(ws, request), { error: prepared.error }); return; }
    const picks = startPicks ? await startPicks.current() : null;
    const catalog = picks ? currentAgentModelCatalog() : null;
    const remembered = picks && catalog ? withRememberedStart(prepared.request, picks, catalog, { defaultAgentId: DEFAULT_AGENT_ID, isKnownAgentId }) : prepared.request;
    const filled: AddSessionRequest = { ...remembered, ...dashboardPermissionFields(remembered) };
    const replyToSocket = socketReply(ws, filled);
    const reply: AddSessionReply = (outcome) => { if (outcome.ok && startPicks && catalog) void startPicks.record(startToRemember(filled, request.setup ?? null, DEFAULT_AGENT_ID, catalog)); replyToSocket(outcome); };
    if (prepared.startClone !== null) {
      const checkedRequest = withShellDefaults(filled);
      const refusal = shellAddSessionRefusal(checkedRequest) ?? addSessionRefusal(checkedRequest) ?? preCloneAccountRefusal(checkedRequest, config);
      if (refusal) { refuseAddSession(checkedRequest, reply, refusal); return; }
      const cloneError = await prepared.startClone();
      if (cloneError !== null) { refuseAddSession(checkedRequest, reply, { error: cloneError }); return; }
    }
    addSession(filled, reply, {});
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

  function addSession(request: AddSessionRequest, reply: AddSessionReply, runSettings: RunSettings): void {
    const msg = withShellDefaults(request);
    const refusal = shellAddSessionRefusal(msg) ?? addSessionRefusal(msg);
    if (refusal) {
      refuseAddSession(msg, reply, refusal);
      return;
    }
    createAddedSession(msg, reply, runSettings);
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
      name, path: projectPath, cloneUrl: msg.cloneUrl, repos,
      agent: requestedAgent && requestedAgent !== DEFAULT_AGENT_ID ? requestedAgent : undefined,
      dangerouslySkipPermissions: skipPerms, saneYolo: skipPerms && msg.saneYolo === true,
      requireExistingPath: needsExistingProjectFolder(msg),
      accountId: sessionAccount.accountId, runSettings: requestedRunSettings(msg, runSettings),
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
    const refusal = conversationResumeRefusal(agentId, resumeSessionId, msg.repos ?? [(msg.path || '').trim()], listAllSessions());
    return refusal === null ? null : { error: refusal };
  }

  function addSessionSetupRefusal(setup: AddSessionRequest['setup'], agentId: string): AddSessionRefusal | null {
    if (!setup) return null;
    if (setup.agent !== agentId) return { error: `The model choice is for ${setup.agent}, but the session runs ${agentId}` };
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
    if (requestedAgent && !isKnownAgentId(requestedAgent)) return { error: `Unknown agent "${requestedAgent}"` };
    const resumeRefusal = addSessionResumeRefusal(msg, requestedAgent || DEFAULT_AGENT_ID);
    if (resumeRefusal) return resumeRefusal;
    const setupRefusal = addSessionSetupRefusal(msg.setup, requestedAgent || DEFAULT_AGENT_ID);
    if (setupRefusal) return setupRefusal;
    const missingRepo = msg.repos?.find((repoPath) => !isExistingDirectory(repoPath));
    if (missingRepo) return { error: missingFolderError(missingRepo) };
    if (!needsExistingProjectFolder(msg)) return null;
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
    const outcome = sess.snooze('operator');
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
    if (agentSessions.get(sess.id) === sess && !sess.resumeSessionId) {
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

  function keptWorkRefusal(firstKept: KeptWorkPath, otherKeptCount: number, keptPaths: KeptWorkPath[]): RemovalRefusal {
    const more = otherKeptCount > 0 ? ` and ${otherKeptCount} more` : '';
    return refuseRemoval(`This session has work not saved in ${firstKept.path} (${firstKept.reason})${more}. Removing it deletes that work.`, keptPaths);
  }

  async function findLocalRemovalRefusal(sess: Session, confirmedKeptPaths: ReadonlySet<string>): Promise<RemovalRefusal | null> {
    const keptPaths = await sess.hasWorkspaceMembers() ? await sess.findWorkspaceKeptWork() : [];
    if (!sess.isWorkspace && await sess.hasUnmergedWork()) {
      const checkoutWork = keptPaths.length > 0 ? ` Its checkouts also hold work not saved: ${keptPaths.map((kept) => kept.path).join(', ')}.` : '';
      return refuseRemoval(`This session has uncommitted changes or commits not merged into its base branch. Removing it deletes them.${checkoutWork}`, keptPaths.length > 0 ? keptPaths : undefined);
    }
    const [firstUnconfirmedKept, ...otherUnconfirmedKept] = keptPaths.filter((kept) => !confirmedKeptPaths.has(kept.path));
    if (firstUnconfirmedKept) return keptWorkRefusal(firstUnconfirmedKept, otherUnconfirmedKept.length, keptPaths);
    if (sess.state === STATES.RUNNING) return refuseRemoval('This session is working. Removing it stops the agent mid-task.');
    if (sess.state === STATES.WAITING) return refuseRemoval('This session is waiting for your input. Removing it stops the agent mid-task.');
    return null;
  }

  async function removeSession(msg: ClientMessageOf<'remove-session'>, findLateRefusal: () => string | null = () => null): Promise<SessionRemoval> {
    const sess = findSession(msg);
    if (!sess) return { ok: true };
    const isDiscardingWork = msg.discardWork === true;
    const isDiscardingWorkspaceWork = isDiscardingWork && await sess.hasWorkspaceMembers();
    if (isDiscardingWorkspaceWork) sess.killSession();

    const refusal = await findLocalRemovalRefusal(sess, new Set(isDiscardingWorkspaceWork ? msg.confirmedKeptPaths ?? [] : []));
    const isRefusalConfirmed = isDiscardingWork && refusal?.error === lastRemovalRefusalBySessionId.get(sess.id);
    if (refusal && !isRefusalConfirmed) {
      lastRemovalRefusalBySessionId.set(sess.id, refusal.error);
      return refusal;
    }
    const lateRefusal = findLateRefusal();
    if (lateRefusal !== null) return { ok: false, error: lateRefusal };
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
      if (other !== sess && other.configuredName === newName) {
        replySessionAction(ws, msg, { id: sess.id, ok: false, error: `A session named "${newName}" already exists. Pick another name.` }, { id: sess.id });
        return;
      }
    }

    if (sess.configuredName === newName) {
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

  function switchSessionModel(msg: ClientMessageOf<'switch-session-model'>): string | null {
    const session = findSession(msg);
    const project = config.projects.find((entry) => entry.id === session?.id);
    if (!session || !project) return SESSION_GONE_TEXT;
    if (session.ephemeral) return 'This session cannot switch models.';
    const setupRefusal = addSessionSetupRefusal(msg.setup, session.agentId);
    if (setupRefusal) return setupRefusal.error;
    if (!BETWEEN_TURN_STATES.includes(session.state) || session.isDeliveryInFlight()) return 'The agent is mid-turn. Switch the model once it finishes.';
    const freshConfig = configStore.save((cfg) => saveModelPick(cfg.projects, session, msg.setup));
    if (!freshConfig) return 'Could not write config.json';
    applyConfigReload(freshConfig);
    return null;
  }

  async function handleSwitchSessionModel(msg: ClientMessageOf<'switch-session-model'>, ws: ControlSocket): Promise<void> {
    const refusal = switchSessionModel(msg);
    replyApplied(ws, msg, 'switch-session-model-result', { id: msg.id, ok: refusal === null, ...(refusal === null ? {} : { error: refusal }) });
    if (refusal === null) await startPicks?.recordModelSwitch(msg.setup);
  }

  async function handleSwitchSessionAccount(msg: ClientMessageOf<'switch-session-account'>, ws: ControlSocket): Promise<void> {
    const refusal = await switchSessionAccount(msg);
    replyApplied(ws, msg, 'switch-session-account-result', { id: msg.id, ok: refusal === null, ...(refusal ?? {}) });
  }

  function handleAnswerTerminalPrompt(msg: ClientMessageOf<'answer-terminal-prompt'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    session.noteOperatorChatSend();
    const isTyped = session.terminalPrompt.answer(msg.promptId, msg.answer);
    replySessionAction(ws, msg, isTyped ? { id: session.id, ok: true } : { id: session.id, ok: false, error: PROMPT_GONE_TEXT }, { id: session.id });
  }

  function handlePlanDecision(msg: ClientMessageOf<'plan-decision'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) {
      replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT });
      return;
    }
    session.noteOperatorChatSend();
    const outcome = session.decidePlan(msg.planId, msg.decision, msg.feedback ?? null);
    if (!outcome.ok) {
      replySessionAction(ws, msg, { id: session.id, ok: false, error: `The plan decision was not applied: ${outcome.reason}.` }, { id: session.id });
      return;
    }
    const followUp = msg.decision === 'terminal' ? null : planDecisionFollowUpText({ agentId: session.agentId, isHeld: outcome.isHeld, decision: msg.decision, feedback: session.planGate?.feedback ?? null });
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
      if (step === 'deliver' && session.planGate?.planId === msg.planId) typePlanFollowUp(session, followUp, ws);
    };
    session.on('hook-event', typeOnceThePlanDialogCloses);
    replySessionAction(ws, msg, { id: session.id, ok: true });
  }

  function typePlanFollowUp(session: Session, followUp: string, ws: ControlSocket): void {
    const delivery = session.deliver(followUp, { when: 'ready', submit: true });
    if (!delivery.ok) sendError(ws, `The plan decision could not be typed into the session: ${delivery.reason}.`, { id: session.id });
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

  function sessionWakeFrames() {
    return (sessionWakes?.pendingWakesBySession() ?? []).map(({ sessionId, wakes }) => ({ type: 'session-wakes', id: sessionId, wakes }));
  }

  async function listAgentConversations(sess: Session): Promise<unknown[]> {
    if (sess.agentId === 'claude-code') {
      return listRepoConversations({ repoPath: sess.path, projectsDir: conversationProjectsDir, git: conversationGit, fsMod: conversationFs });
    }
    if (sess.agentId === 'codex') {
      return listCodexRepoConversations({ repoPath: sess.path, rolloutRoots: codexRolloutRoots(sess.launchEnv()), git: conversationGit, fsMod: conversationFs.promises });
    }
    throw new Error(`${getAdapter(sess.agentId)?.label ?? sess.agentId} conversations cannot be listed`);
  }

  async function handleListConversations(msg: ClientMessageOf<'list-conversations'>, ws: ControlSocket): Promise<void> {
    const sess = findSession(msg);
    if (!sess) {
      ws.send(JSON.stringify({ type: 'conversations', requestId: msg.requestId || null, id: msg.id || null, conversations: [], error: 'Session not found' }));
      return;
    }
    let conversations: unknown[] = [];
    try {
      conversations = await listAgentConversations(sess);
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
    if (!conversationId) return null;
    return conversationHolderRefusal(conversationId, listAllSessions().filter((other) => other !== sess));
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

  function handleKillSession(msg: ClientMessageOf<'kill'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) { replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT }); return; }
    session.killSession(); replySessionAction(ws, msg, { id: session.id, ok: true });
  }
  function handleDismissSession(msg: ClientMessageOf<'dismiss'>, ws: ControlSocket): void {
    const session = findSession(msg);
    if (!session) { replySessionAction(ws, msg, { id: msg.id, ok: false, error: SESSION_GONE_TEXT }); return; }
    if (msg.expectedState !== undefined && session.state !== msg.expectedState) { replySessionAction(ws, msg, { id: session.id, ok: true }); return; }
    session.dismiss(); replySessionAction(ws, msg, { id: session.id, ok: true });
  }
  const transferHandlers = createSessionTransferHandlers({ context, config, readTracePage: deps.readTracePage ?? null, setupRefusal: addSessionSetupRefusal, sendFirstPrompt, rollbackCreatedSession: async (sessionId) => { await removeSession({ type: 'remove-session', id: sessionId, discardWork: true }); } });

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
    'plan-decision': handlePlanDecision,
    'answer-terminal-prompt': handleAnswerTerminalPrompt,
    'switch-session-account': handleSwitchSessionAccount,
    'switch-session-model': handleSwitchSessionModel,
    'link-session-pr': handleLinkSessionPr,
    'unlink-session-pr': handleUnlinkSessionPr,
    'cancel-wake': handleCancelWake,
    'kill': handleKillSession,
    'start-session': handleStartSession,
    'snooze-session': handleSnoozeSession,
    'restart': (msg: ClientMessageOf<'restart'>, ws: ControlSocket) => restartSession(msg, ws, (s, options) => s.restart(options)),
    'force-restart': (msg: ClientMessageOf<'force-restart'>, ws: ControlSocket) => restartSession(msg, ws, (s, options) => s.forceRestart(options)),
    'dismiss': handleDismissSession,
    'secret-decision': handleSecretDecision,
    'secret-revoke': handleSecretRevoke,
    'age-file-remove': handleAgeFileRemove,
    'age-file-update': handleAgeFileUpdate,
    'secret-source-test': handleSecretSourceTest,
    'export-session-transfer': transferHandlers.exportTransfer,
    'import-session-transfer': async (request: ClientMessageOf<'import-session-transfer'>, socket: ControlSocket) => { replyApplied(socket, request, 'import-session-transfer-result', await transferHandlers.importTransfer(request)); },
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
    'switch-session-model': (msg, requestId, message) => ({ type: 'switch-session-model-result', requestId, id: typeof msg?.id === 'string' ? msg.id : '', ok: false, error: message }),
    'secret-decision': (msg, requestId) => ({ type: 'session-action-result', requestId, ...(typeof msg?.id === 'string' ? { id: msg.id } : {}), ok: false, error: UNREADABLE_SECRET_DECISION_TEXT }),
    'secret-source-test': (_msg, requestId, message) => ({ type: 'secret-source-test-result', requestId, ok: false, message, detail: '' }),
    'export-session-transfer': transferHandlers.invalidReplies['export-session-transfer'],
    'import-session-transfer': transferHandlers.invalidReplies['import-session-transfer'],
  } satisfies InvalidReplyTable;

  packLaunchers?.attachSessionStarter(startSession, createFinishedRuns({ findSession: (id) => sessions.get(id), sessionWakes, secrets, removeSession }));
  return { handlers, invalidReplies, connectFrames: sessionWakeFrames, removeExitedSession };
}

export { createSessionHandlers };
