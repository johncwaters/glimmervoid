import agentConnectHTML from './components/agent-connect-dialog.html?raw';
import { createActionStatus, DEFAULT_REPLY_TIMEOUT_MS, requestFailureText } from './action-status.ts';
import { sendControlRequest } from './control-ws.ts';
import { onSettingsPayloadChanged } from './state/collections/settings.ts';
import { ConnectableAgent } from '#shared/contracts/control-messages.ts';
import type { AgentLoginStatus, InstallDetail } from '#shared/contracts/control-messages.ts';
import { agentAccountOf, agentAccountSummary, CONNECTABLE_AGENT_NAMES, onAgentAccountsChanged, refreshAgentAccounts } from './agent-logins.ts';
import { el, markAsNotCredential, query, queryTag, writeClipboardText } from './dom-helpers.ts';
import { createSandboxedFrame } from './sandboxed-frame.ts';
import { button } from './ui/button.ts';
import { emptyState } from './ui/empty-state.ts';
import { radio } from './ui/checkbox.ts';
import { field } from './ui/field.ts';
import { applyDialogAria, buildDialogShell, createModalOverlay } from './session-card/modal.ts';
import { mountAddSessionPicker } from './add-session/AddSessionPicker.tsx';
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

type SignInLogin = Pick<AgentLoginStatus, 'state' | 'verificationUrl' | 'userCode' | 'needsPastedCode'>;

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

function mountSignInDialog(binding: SignInDialogBinding) {
  const { dialog, close } = createModalOverlay();
  dialog.innerHTML = agentConnectHTML;
  applyDialogAria(dialog, 'agent-connect-title');
  query(dialog, '#agent-connect-title').textContent = binding.title;
  query(dialog, '#agent-connect-intro').textContent = binding.intro;
  const stateEl = query(dialog, '#agent-connect-state');
  const stepsEl = query(dialog, '#agent-connect-steps');
  const linkEl = queryTag(dialog, '#agent-connect-link', 'a');
  const codeRowEl = query(dialog, '#agent-connect-code-row');
  const codeEl = query(dialog, '#agent-connect-code');
  const pasteLabelEl = query(dialog, '#agent-connect-paste-label');
  const pasteInput = markAsNotCredential(queryTag(dialog, '#agent-connect-paste', 'input'));
  const errorEl = query(dialog, '#agent-connect-error');
  const closeButton = button({ variant: 'secondary', label: 'Close' });
  const stopButton = button({ variant: 'secondary', label: 'Stop sign-in', hidden: true });
  const submitButton = button({ variant: 'primary', label: 'Submit code', hidden: true });
  const startButton = button({ variant: 'primary', label: 'Start sign-in' });
  query(dialog, '#agent-connect-actions').append(closeButton, stopButton, submitButton, startButton);

  function render() {
    if (!dialog.isConnected) {
      unsubscribe();
      return;
    }
    const login = binding.readLogin();
    const isConnecting = login?.state === 'connecting';
    stateEl.textContent = binding.summary();
    startButton.hidden = isConnecting || (binding.hidesStartWhenSignedIn && login?.state === 'signed-in');
    stopButton.hidden = !isConnecting;
    const verificationUrl = isConnecting ? login.verificationUrl : null;
    stepsEl.hidden = verificationUrl === null;
    linkEl.href = verificationUrl ?? '';
    linkEl.textContent = verificationUrl ?? '';
    codeRowEl.hidden = !login?.userCode;
    codeEl.textContent = login?.userCode ?? '';
    const needsPastedCode = isConnecting && login.needsPastedCode;
    pasteLabelEl.hidden = !needsPastedCode;
    submitButton.hidden = !needsPastedCode;
  }

  async function run(request: () => Promise<string | null>, pressedButton: HTMLButtonElement) {
    pressedButton.disabled = true;
    errorEl.textContent = '';
    const error = await request();
    if (error) errorEl.textContent = error;
    pressedButton.disabled = false;
    render();
  }

  startButton.addEventListener('click', () => { void run(binding.start, startButton); });
  stopButton.addEventListener('click', () => { void run(binding.cancel, stopButton); });
  submitButton.addEventListener('click', () => {
    const code = pasteInput.value;
    pasteInput.value = '';
    void run(() => binding.submitCode(code), submitButton);
  });
  pasteInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    submitButton.click();
  });
  closeButton.addEventListener('click', close);
  const unsubscribe = binding.subscribe(render);
  render();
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

export function openRemoteSetupDialog() {
  const { dialog, close, actions, btnCancel } = buildDialogShell({ title: 'Set up a remote host' });
  const warning = el('p', 'dialog-hint', 'The setup session uses your ssh keys. It runs commands on the remote host over ssh and asks before each one. Glimmervoid deletes its working folder when the session ends.');
  const agentChoices = el('div', 'hooks-type-row');
  agentChoices.setAttribute('role', 'radiogroup');
  const agentField = field({ label: 'Agent', control: agentChoices });
  const status = createActionStatus();
  const startButton = button({ variant: 'primary', label: 'Start setup' });
  startButton.disabled = true;
  btnCancel.addEventListener('click', close);
  actions.append(startButton);
  dialog.append(warning, agentField.element, status.element, actions);
  let installedAgents: { id: ConnectableAgent; label: string }[] = [];
  let chosenAgent: ConnectableAgent | null = null;
  let isStarting = false;

  function renderAgentChoices() {
    if (chosenAgent === null || !installedAgents.some((agent) => agent.id === chosenAgent)) chosenAgent = installedAgents[0]?.id ?? null;
    agentChoices.replaceChildren(...installedAgents.map((agent) => radio({
      name: 'remote-setup-agent',
      value: agent.id,
      label: agent.label,
      checked: agent.id === chosenAgent,
      onSelect: () => { chosenAgent = agent.id; },
    }).element));
    if (installedAgents.length === 0) agentChoices.append(el('span', '', 'Install Claude Code or Codex on this machine first.'));
    startButton.disabled = isStarting || chosenAgent === null;
  }

  async function loadInstalledAgents() {
    status.show('busy', 'Checking which agents are installed.');
    try {
      const reply = await sendControlRequest('list-agents', {}, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS });
      if (reply.type !== 'agents-listed') {
        status.show('error', 'The agent list did not load.');
        return;
      }
      installedAgents = reply.agents.flatMap((agent) => {
        const parsedAgent = ConnectableAgent.safeParse(agent.id);
        if (!parsedAgent.success || !agent.resolvable) return [];
        return [{ id: parsedAgent.data, label: agent.label }];
      });
      status.clear();
      renderAgentChoices();
    } catch (reason) {
      status.show('error', `The server did not answer (${requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS)}).`);
    }
  }

  startButton.addEventListener('click', async () => {
    if (chosenAgent === null) return;
    isStarting = true;
    startButton.disabled = true;
    status.show('busy', 'Starting the setup session.');
    const outcome = await startRemoteSetupAction({ agent: chosenAgent, describeFailure: remoteSetupFailureText });
    isStarting = false;
    renderAgentChoices();
    if (outcome.ok) {
      close();
      return;
    }
    status.show('error', remoteSetupFailureText(outcome));
  });

  void loadInstalledAgents();
}


let openAddSessionSheet: { dialog: HTMLElement; refresh: () => void; applyLiveSettings: () => void } | null = null;

onSettingsPayloadChanged(() => {
  if (!openAddSessionSheet?.dialog.isConnected) return;
  openAddSessionSheet.applyLiveSettings();
});

export function createAddSessionDialog(onStudioStarted: ((mainId: string) => void) | null = null, studioRepoDir: string | null = null) {
  const { overlay, dialog, close } = createModalOverlay({ dialogClass: 'dialog add-session-dialog', closeOnBackdrop: false });
  overlay.classList.add('add-session-overlay');
  const picker = mountAddSessionPicker(dialog, { onStarted: close, onCancel: close, onStudioStarted, studioRepoDir });
  openAddSessionSheet = { dialog, refresh: picker.refresh, applyLiveSettings: picker.applyLiveSettings };
  applyDialogAria(dialog, 'add-session-title');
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

export function openInstallDetailsDialog(sessionName: string, installDetails: readonly InstallDetail[]) {
  const { dialog, close, actions, btnCancel: btnClose } = buildDialogShell({
    title: 'Dependency install details',
    dialogClass: 'dialog dialog-report',
    cancelLabel: 'Close',
  });
  const detailsText = installDetailsText(sessionName, installDetails);
  const copyStatus = el('span', 'dialog-report-meta');
  copyStatus.setAttribute('role', 'status');
  const btnCopy = button({ variant: 'secondary', label: 'Copy' });
  btnCopy.addEventListener('click', () => {
    const copied = writeClipboardText(detailsText);
    if (!copied) {
      copyStatus.textContent = 'Copying is not available here; select the text instead.';
      return;
    }
    void copied.then(() => { copyStatus.textContent = 'Copied.'; }, () => { copyStatus.textContent = 'Could not copy; select the text instead.'; });
  });
  actions.prepend(copyStatus, btnCopy);
  dialog.append(el('pre', 'dialog-report-body', detailsText), actions);
  btnClose.addEventListener('click', close);
  requestAnimationFrame(() => btnClose.focus());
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
