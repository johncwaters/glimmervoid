import { DEFAULT_REPLY_TIMEOUT_MS, requestFailureText } from './action-status.ts';
import { sendControlRequest } from './control-ws.ts';
import { onSettingsPayloadChanged } from './state/collections/settings.ts';
import { ConnectableAgent } from '#shared/contracts/control-messages.ts';
import type { InstallDetail, ServerMessage } from '#shared/contracts/control-messages.ts';
import { agentAccountOf, agentAccountSummary, CONNECTABLE_AGENT_NAMES, onAgentAccountsChanged, refreshAgentAccounts } from './agent-logins.ts';
import { el } from './dom-helpers.ts';
import { createSandboxedFrame } from './sandboxed-frame.ts';
import { button } from './ui/button.ts';
import { emptyState } from './ui/empty-state.ts';
import { applyDialogAria, buildDialogShell, createModalOverlay } from './session-card/modal.ts';
import { mountAddSessionPicker } from './add-session/AddSessionPicker.tsx';
import { mountAgentSignInDialog } from './dialogs/AgentSignInDialog.tsx';
import { mountInstallDetailsDialog } from './dialogs/InstallDetailsDialog.tsx';
import { mountRemoteSetupDialog } from './dialogs/RemoteSetupDialog.tsx';
import type { InstalledAgentList } from './dialogs/RemoteSetupDialog.tsx';
import type { AgentSignInView, SignInLogin } from './dialogs/AgentSignInDialog.tsx';
import { createSyncedSignal } from './ui/store-signal.ts';
import agentAccountAddAction from './state/actions/agent-account-add.ts';
import agentAccountCancelAction from './state/actions/agent-account-cancel.ts';
import agentAccountCodeAction from './state/actions/agent-account-code.ts';
import agentAccountSignInAction from './state/actions/agent-account-sign-in.ts';
import startRemoteSetupAction from './state/actions/start-remote-setup.ts';
import type { ActionFailure, ActionResult } from './state/define-action.ts';
import { onSessionTick } from './session-card/session-tick.ts';
import { formatAgo } from './poll-ago.ts';
import { formatTrailOffset, trailContentKey, trailStatusText, trailTimelineRows } from './radar/radar-core.ts';
import type { InvestigationView } from './radar/radar-core.ts';

interface SignInDialogBinding {
  title: string;
  intro: string;
  hidesStartWhenSignedIn: boolean;
  readLogin: () => SignInLogin | null;
  summary: () => string;
  subscribe: (listener: () => void) => () => void;
  refresh: () => void;
  start: () => Promise<string | null>;
  cancel: () => Promise<string | null>;
  submitCode: (code: string) => Promise<string | null>;
}

const SIGN_IN_FAILED_TEXT = 'The sign-in did not go through.';

function serverDidNotAnswerText(failure: ActionFailure): string {
  return `The server did not answer (${requestFailureText(new Error(failure.cause), DEFAULT_REPLY_TIMEOUT_MS)}).`;
}

function signInFailureText(failure: ActionFailure): string {
  const reply = failure.refusedReply;
  if (reply === null) return serverDidNotAnswerText(failure);
  return reply.type === 'agent-accounts-result' && reply.error ? reply.error : SIGN_IN_FAILED_TEXT;
}

function remoteSetupFailureText(failure: ActionFailure): string {
  const reply = failure.refusedReply;
  if (reply === null) return serverDidNotAnswerText(failure);
  return reply.type === 'start-remote-setup-result' && reply.error ? reply.error : 'The setup session did not start.';
}

const SIGN_IN_TITLE_ID = 'agent-connect-title';

function signInViewOf(binding: SignInDialogBinding): AgentSignInView {
  return { summary: binding.summary(), login: binding.readLogin() };
}

function mountSignInDialog(binding: SignInDialogBinding) {
  const { dialog, close } = createModalOverlay();
  applyDialogAria(dialog, SIGN_IN_TITLE_ID);
  const view = createSyncedSignal(signInViewOf(binding));
  const showLatest = () => { view.update(signInViewOf(binding)); };
  const unsubscribe = binding.subscribe(() => {
    if (!dialog.isConnected) {
      unsubscribe();
      return;
    }
    showLatest();
  });
  const thenShowLatest = async (request: Promise<string | null>): Promise<string | null> => {
    const error = await request;
    showLatest();
    return error;
  };
  mountAgentSignInDialog(dialog, {
    titleId: SIGN_IN_TITLE_ID,
    title: binding.title,
    intro: binding.intro,
    hidesStartWhenSignedIn: binding.hidesStartWhenSignedIn,
    view,
    actions: {
      start: () => thenShowLatest(binding.start()),
      cancel: () => thenShowLatest(binding.cancel()),
      submitCode: (code) => thenShowLatest(binding.submitCode(code)),
      close,
    },
  });
  binding.refresh();
}

export function openAgentAccountDialog(agent: ConnectableAgent, existingAccountId: string | null = null) {
  const name = CONNECTABLE_AGENT_NAMES[agent];
  let accountId = existingAccountId;
  const send = async (run: (describeFailure: (failure: ActionFailure) => string) => Promise<ActionResult>): Promise<string | null> => {
    const outcome = await run(signInFailureText);
    if (!outcome.ok) return signInFailureText(outcome);
    if (outcome.reply.type === 'agent-accounts-result' && outcome.reply.accountId !== undefined) accountId = outcome.reply.accountId;
    return null;
  };
  const readAccount = () => (accountId === null ? null : agentAccountOf(accountId));
  async function addAccount() {
    if (accountId !== null) {
      const cancelledAccountId = accountId;
      await send((describeFailure) => agentAccountCancelAction({ accountId: cancelledAccountId, describeFailure }));
    }
    accountId = null;
    return send((describeFailure) => agentAccountAddAction({ agent, describeFailure }));
  }
  mountSignInDialog({
    title: existingAccountId === null ? `Add a ${name} account` : `Sign in to ${readAccount()?.label ?? name}`,
    hidesStartWhenSignedIn: true,
    intro: `The account gets its own folder and login. Settings, hooks, skills, plugins, MCP servers and conversations stay shared with ${name} on this machine. The sign-in runs here and is never recorded.`,
    readLogin: () => {
      const login = readAccount()?.login ?? null;
      return login === null || login.state === 'unchecked' ? null : { ...login, state: login.state };
    },
    summary: () => agentAccountSummary(readAccount()),
    subscribe: onAgentAccountsChanged,
    refresh: refreshAgentAccounts,
    start: existingAccountId === null ? addAccount : () => send((describeFailure) => agentAccountSignInAction({ accountId: existingAccountId, describeFailure })),
    cancel: () => {
      const cancelledAccountId = accountId;
      return cancelledAccountId === null ? Promise.resolve(null) : send((describeFailure) => agentAccountCancelAction({ accountId: cancelledAccountId, describeFailure }));
    },
    submitCode: (code) => {
      const codeAccountId = accountId;
      return codeAccountId === null ? Promise.resolve(null) : send((describeFailure) => agentAccountCodeAction({ accountId: codeAccountId, code, describeFailure }));
    },
  });
}

const REMOTE_SETUP_TITLE_ID = 'remote-setup-title';

async function loadInstalledAgents(): Promise<InstalledAgentList> {
  try {
    const reply = await sendControlRequest('list-agents', {}, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS });
    if (reply.type !== 'agents-listed') return { kind: 'failed', text: 'The agent list did not load.' };
    const agents = reply.agents.flatMap((agent) => {
      const parsedAgent = ConnectableAgent.safeParse(agent.id);
      if (!parsedAgent.success || !agent.resolvable) return [];
      return [{ id: parsedAgent.data, label: agent.label }];
    });
    return { kind: 'loaded', agents };
  } catch (reason) {
    return { kind: 'failed', text: `The server did not answer (${requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS)}).` };
  }
}

export function openRemoteSetupDialog() {
  const { dialog, close } = createModalOverlay();
  applyDialogAria(dialog, REMOTE_SETUP_TITLE_ID);
  const agentList = createSyncedSignal<InstalledAgentList>({ kind: 'loading' });
  mountRemoteSetupDialog(dialog, {
    titleId: REMOTE_SETUP_TITLE_ID,
    agentList,
    start: async (agent) => {
      const outcome = await startRemoteSetupAction({ agent, describeFailure: remoteSetupFailureText });
      return outcome.ok ? null : remoteSetupFailureText(outcome);
    },
    close,
  });
  void loadInstalledAgents().then((list) => { agentList.update(list); });
}


let openAddSessionSheet: { dialog: HTMLElement; refresh: () => void; applyLiveSettings: () => void; applyAgentsBroadcast: (message: ServerMessage) => void } | null = null;

onSettingsPayloadChanged(() => {
  if (!openAddSessionSheet?.dialog.isConnected) return;
  openAddSessionSheet.applyLiveSettings();
});

export function createAddSessionDialog(onStudioStarted: ((mainId: string) => void) | null = null, studioRepoDir: string | null = null) {
  const { overlay, dialog, close } = createModalOverlay({ dialogClass: 'dialog add-session-dialog', closeOnBackdrop: false });
  overlay.classList.add('add-session-overlay');
  const picker = mountAddSessionPicker(dialog, { onStarted: close, onCancel: close, onStudioStarted, studioRepoDir });
  openAddSessionSheet = { dialog, refresh: picker.refresh, applyLiveSettings: picker.applyLiveSettings, applyAgentsBroadcast: picker.applyAgentsBroadcast };
  applyDialogAria(dialog, 'add-session-title');
}

export function applyAgentsListedBroadcast(message: ServerMessage) {
  if (!openAddSessionSheet?.dialog.isConnected) return;
  openAddSessionSheet.applyAgentsBroadcast(message);
}

export function refreshOpenAddSessionDialog() {
  if (!openAddSessionSheet?.dialog.isConnected) return;
  openAddSessionSheet.refresh();
}

export function createRadarReportDialog({
  issueId,
  issueTitle,
  format,
  content,
  message,
  error,
}: {
  issueId: string;
  issueTitle?: string;
  format?: string;
  content?: string;
  message?: string;
  error?: string;
}) {
  const { dialog, close, actions, btnCancel: btnClose } = buildDialogShell({
    title: 'Investigation report',
    dialogClass: 'dialog dialog-report',
    cancelLabel: 'Close',
  });
  const metaEl = el('div', 'dialog-report-meta', issueTitle || issueId || '');
  let bodyEl: HTMLIFrameElement | HTMLPreElement | null = null;
  if (format === 'html' && !error && !message) {
    bodyEl = createSandboxedFrame({ source: { kind: 'srcdoc', html: content || '' }, className: 'dialog-report-frame', title: 'Investigation report', allowsScripts: false });
  }
  if (!bodyEl) {
    bodyEl = el('pre', error ? 'dialog-report-body dialog-report-error' : 'dialog-report-body', error || message || content || '');
  }
  dialog.append(metaEl, bodyEl, actions);
  btnClose.addEventListener('click', close);
  requestAnimationFrame(() => btnClose.focus());
}

const INSTALL_KIND_TEXT: Record<InstallDetail['kind'], string> = {
  'tool-missing': 'package manager not found',
  'folder-missing': 'folder no longer exists',
  failed: 'install failed',
  'timed-out': 'timed out after 10 minutes',
};

function installDetailsText(sessionName: string, installDetails: readonly InstallDetail[]): string {
  const sections = installDetails.map((detail) => [
    `Folder: ${detail.folder}`,
    `Result: ${INSTALL_KIND_TEXT[detail.kind]}`,
    `Command: ${detail.command}`,
    `PATH searched: ${detail.searchedPath || '(empty)'}`,
    'Last output:',
    ...(detail.outputTail.length ? detail.outputTail.map((line) => `  ${line}`) : ['  (no output)']),
  ].join('\n'));
  return [`Session: ${sessionName}`, ...sections].join('\n\n');
}

const INSTALL_DETAILS_TITLE_ID = 'install-details-title';

export function openInstallDetailsDialog(sessionName: string, installDetails: readonly InstallDetail[]) {
  const { dialog, close } = createModalOverlay({ dialogClass: 'dialog dialog-report' });
  applyDialogAria(dialog, INSTALL_DETAILS_TITLE_ID);
  mountInstallDetailsDialog(dialog, { titleId: INSTALL_DETAILS_TITLE_ID, detailsText: installDetailsText(sessionName, installDetails), close });
  requestAnimationFrame(() => dialog.querySelector<HTMLButtonElement>('[data-action="close-install-details"]')?.focus());
}

export interface InvestigationDialog {
  update: (view: InvestigationView) => void;
  isOpen: () => boolean;
  close: () => void;
}

export function createInvestigationDialog({ issueTitle, projectLabel, onOpenReport }: {
  issueTitle: string;
  projectLabel: string;
  onOpenReport: () => void;
}): InvestigationDialog {
  const { dialog, close, actions, btnCancel: btnClose } = buildDialogShell({
    title: 'Investigation',
    dialogClass: 'dialog dialog-report',
    cancelLabel: 'Close',
  });
  const metaEl = el('div', 'dialog-report-meta', projectLabel ? `${projectLabel}: ${issueTitle}` : issueTitle);
  const statusEl = el('p', 'dialog-trail-status');
  const summaryEl = el('p', 'dialog-trail-summary');
  const listEl = el('ol', 'dialog-trail-steps');
  const emptyEl = emptyState({ text: 'No tool calls yet; the session is reading the issue.' });
  const btnReport = button({ variant: 'secondary', label: 'Open report', hidden: true });
  btnReport.addEventListener('click', () => { close(); onOpenReport(); });
  actions.prepend(btnReport);
  dialog.append(metaEl, statusEl, summaryEl, listEl, emptyEl, actions);
  btnClose.addEventListener('click', close);
  requestAnimationFrame(() => btnClose.focus());

  let current: InvestigationView | null = null;
  let renderedKey = '';

  function renderSteps(view: InvestigationView) {
    const wasAtBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 24;
    const key = trailContentKey(view);
    if (renderedKey !== key) {
      listEl.textContent = '';
      for (const row of trailTimelineRows(view.steps)) {
        const item = el('li', `dialog-trail-step dialog-trail-${row.kind}`);
        const text = row.kind === 'note' ? row.text : `${row.stepCount} ${row.stepCount === 1 ? 'step' : 'steps'}`;
        item.append(
          el('span', 'dialog-trail-at', formatTrailOffset(view.startedAt, row.at)),
          el('span', 'dialog-trail-detail', text),
        );
        listEl.append(item);
      }
      renderedKey = key;
    }
    emptyEl.hidden = view.steps.length > 0 || !view.inFlight;
    listEl.hidden = view.steps.length === 0;
    if (wasAtBottom) listEl.scrollTop = listEl.scrollHeight;
  }

  function paintStatus(view: InvestigationView) {
    statusEl.textContent = trailStatusText(view, formatAgo(view.startedAt));
  }

  function paint() {
    if (!current) return;
    paintStatus(current);
    statusEl.dataset.tone = current.inFlight ? 'live' : 'done';
    summaryEl.textContent = current.summaryLine;
    summaryEl.hidden = !current.summaryLine;
    btnReport.hidden = current.inFlight || !current.verdict;
    renderSteps(current);
  }

  const stopTicking = onSessionTick(() => {
    if (!dialog.isConnected) { stopTicking(); return; }
    if (!current?.inFlight) return;
    paintStatus(current);
  });

  return {
    update(view) {
      current = view;
      paint();
    },
    isOpen: () => dialog.isConnected,
    close: () => { stopTicking(); close(); },
  };
}
