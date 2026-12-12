import { requestFailureText, DEFAULT_REPLY_TIMEOUT_MS } from '../action-status.ts';
import { ANSWER_UNKNOWN_TEXT, sendControlMsg, sendControlRequest } from '../control-ws.ts';
import { currentNotificationChoice, ensureNotificationPermission } from '../notifications.ts';
import { setNotificationsEnabled } from '../ui-prefs.ts';
import type { OperatorActionOf } from '#shared/contracts/control-messages.ts';
import { agentChoiceViewOf, agentSummaryText, chosenRepoOf, decideFirstRunSteps, decideOnboardingStepReports, gitRepoChoicesIn, hasGitCheckoutIn, onboardingStepReportKey, rootsToAutoSave } from './first-run-checklist-core.ts';
import type { FirstRunSteps } from './first-run-checklist-core.ts';
import { createFirstRunChecklistState, NO_STATUS } from './first-run-checklist-state.ts';
import type { FirstRunActions } from './first-run-checklist-state.ts';
import { playLockMarkThroughLight } from '../loading-unlock.ts';
import { revealAddedSession } from '../session-actions.ts';
import { addSessionFailureText } from '../session-actions-core.ts';
import addSessionAction from '../state/actions/add-session.ts';
import { suggestSessionName } from '../session-card/naming.ts';
import { sessionNameBase } from '../add-session-core.ts';
import { hasUnsettledCloneJobs, onCloneJobsSettled } from './clone-jobs.ts';
import { buildHostReadyRows } from '../host-ready/host-ready-rows.ts';
import { createFirstRunChecklist } from './FirstRunChecklist.tsx';
import { createRepoRootsAdder } from './RepoRootsAdder.tsx';
import { saveRepoRoots } from './repo-roots-adder.ts';

type FirstRunInputs = { agentListing: unknown; hasGitCheckout: boolean };

const ONBOARDING_ACTION_BY_SOURCE = { typed: 'add-root-typed', suggested: 'add-root-suggested', 'cloned-url': 'clone-url', 'cloned-github': 'clone-github', created: 'create-repository' } as const satisfies Record<string, OperatorActionOf<'onboarding'>>;
const AUTO_RESCAN_GAP_MS = 5000;

const state = createFirstRunChecklistState();
const reportedStepKeys = new Set<string>();
let checklistEl: HTMLElement | null = null;
let repoRootsAdder: ReturnType<typeof createRepoRootsAdder> | null = null;
let latestInputs: FirstRunInputs | null = null;
let loadSequence = 0;
let hasTriedSavingFoundRoots = false;
let lastAutoRescanAtMs = Number.NEGATIVE_INFINITY;

function reportOnboardingAction(action: OperatorActionOf<'onboarding'>) {
  sendControlMsg({ type: 'dashboard-telemetry', event: 'operator_action', properties: { surface: 'onboarding', action } });
}

function reportOnboardingStepChanges(steps: FirstRunSteps) {
  for (const report of decideOnboardingStepReports(reportedStepKeys, steps)) {
    const isSent = sendControlMsg({ type: 'dashboard-telemetry', event: 'onboarding_step', properties: report });
    if (isSent) reportedStepKeys.add(onboardingStepReportKey(report));
  }
}

function reportFirstSessionStarted() {
  reportOnboardingAction('start-session');
  const report = { step: 'first_session', state: 'done' } as const;
  if (sendControlMsg({ type: 'dashboard-telemetry', event: 'onboarding_step', properties: report })) reportedStepKeys.add(onboardingStepReportKey(report));
}

function chosenRepo() {
  return chosenRepoOf(state.repoChoices.peek(), state.chosenRepoPath.peek());
}

function decideSteps(inputs: FirstRunInputs): FirstRunSteps {
  return decideFirstRunSteps({ ...inputs, notificationChoice: state.notificationChoice.peek(), hasChosenRepo: chosenRepo() !== null, hasStarted: false });
}

function applySteps(steps: FirstRunSteps) {
  const wasRepoRootsCurrent = state.steps.peek().repoRoots === 'current';
  state.steps.update(steps);
  if (steps.repoRoots === 'current' && !wasRepoRootsCurrent) renewHostReadyRows();
  reportOnboardingStepChanges(steps);
}

function chooseRepo(path: string | null) {
  state.chosenRepoPath.update(path);
  state.repoQuery.update('');
  state.startStatus.update(NO_STATUS);
  if (latestInputs) applySteps(decideSteps(latestInputs));
}

function repoRootsAdderElement(): HTMLElement {
  repoRootsAdder ??= createRepoRootsAdder({ onAdded: (source) => {
    reportOnboardingAction(ONBOARDING_ACTION_BY_SOURCE[source]);
    state.isRepoAdded.update(true);
    void loadFirstRunState({ rescanAgents: false });
  }, lifecycleHost: document.documentElement });
  return repoRootsAdder.element;
}

function focusGithubConnect() {
  const adderElement = repoRootsAdderElement();
  const connectTarget = adderElement.querySelector<HTMLElement>('[data-action="github-connect"]:not([hidden])') ?? adderElement.querySelector<HTMLElement>('.repo-roots-adder-github');
  if (!connectTarget) return;
  if (!(connectTarget instanceof HTMLButtonElement)) connectTarget.tabIndex = -1;
  connectTarget.scrollIntoView({ block: 'center' });
  connectTarget.focus();
}

function renewHostReadyRows() {
  state.hostReadyRows.update(buildHostReadyRows({ openGithubConnection: focusGithubConnect }).element);
}

function answerNotifications(choice: 'allow' | 'skip') {
  reportOnboardingAction(choice === 'allow' ? 'allow-notifications' : 'skip-notifications');
  if (choice === 'skip') {
    setNotificationsEnabled(false);
    void loadFirstRunState({ rescanAgents: false });
    return;
  }
  state.isAskingNotifications.update(true);
  void ensureNotificationPermission().then(() => loadFirstRunState({ rescanAgents: false })).finally(() => state.isAskingNotifications.update(false));
}

function startFirstSession(prompt: string) {
  const repo = chosenRepo();
  if (!repo || state.isStarting.peek()) return;
  state.isStarting.update(true);
  state.startStatus.update({ tone: 'busy', text: 'Starting the session' });
  const agentId = agentChoiceViewOf(state.agentListing.peek(), state.chosenAgentId.peek()).pickedId;
  const request = { name: suggestSessionName(sessionNameBase(repo.name)), path: repo.path, prompt, agent: agentId };
  const markEl = checklistEl?.querySelector('.first-run-mark');
  void (markEl ? playLockMarkThroughLight(markEl) : Promise.resolve())
    .then(() => addSessionAction({ ...request, failureWords: 'first-run' }))
    .then((result) => {
      if (result.ok) {
        state.startStatus.update(NO_STATUS);
        reportFirstSessionStarted();
        if (result.reply.type === 'add-session-result' && result.reply.ok) revealAddedSession(result.reply.sessionId);
        return;
      }
      state.startStatus.update({ tone: 'error', text: result.cause === ANSWER_UNKNOWN_TEXT ? result.cause : addSessionFailureText(result.error.message, result.refusedReply) });
    })
    .catch((reason: unknown) => {
      state.startStatus.update({ tone: 'error', text: addSessionFailureText(requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS), null) });
    })
    .finally(() => state.isStarting.update(false));
}

const actions: FirstRunActions = {
  rescan: () => {
    reportOnboardingAction('rescan');
    void loadFirstRunState({ rescanAgents: true });
  },
  answerNotifications,
  chooseRepo,
  startSession: startFirstSession,
  noteMissingPrompt: () => state.startStatus.update({ tone: 'error', text: 'Write a prompt first.' }),
};

async function loadFirstRunState({ rescanAgents }: { rescanAgents: boolean }) {
  loadSequence += 1;
  const sequenceAtStart = loadSequence;
  state.isLoading.update(true);
  try {
    const [agentListing, rootsScan] = await Promise.all([
      sendControlRequest('list-agents', rescanAgents ? { rescan: true } : {}, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS }),
      sendControlRequest('scan-repo-roots', { includeSuggestions: true, includeActivity: true }, { timeoutMs: DEFAULT_REPLY_TIMEOUT_MS }),
    ]);
    if (sequenceAtStart !== loadSequence) return;
    const isRootsScan = rootsScan.type === 'repo-roots-scanned';
    const suggestions = isRootsScan ? rootsScan.suggestions ?? [] : [];
    const hasGitCheckout = isRootsScan && hasGitCheckoutIn(rootsScan.directories);
    const foundRoots = rootsToAutoSave(hasGitCheckout, suggestions);
    if (foundRoots.length > 0 && !hasTriedSavingFoundRoots) {
      hasTriedSavingFoundRoots = true;
      const saveError = await saveRepoRoots(foundRoots).catch((reason: unknown) => String(reason));
      if (sequenceAtStart !== loadSequence) return;
      if (!saveError) {
        void loadFirstRunState({ rescanAgents: false });
        return;
      }
    }
    state.notificationChoice.update(currentNotificationChoice());
    state.repoChoices.update(isRootsScan ? gitRepoChoicesIn(rootsScan.directories) : []);
    state.repoRoots.update(isRootsScan ? rootsScan.directories.map((directory) => directory.root) : []);
    state.agentListing.update(agentListing);
    state.agentSummary.update(agentSummaryText(agentListing));
    latestInputs = { agentListing, hasGitCheckout: hasGitCheckout && !hasUnsettledCloneJobs() };
    const steps = decideSteps(latestInputs);
    if (rescanAgents) state.hasRescanFoundNoAgent.update(steps.agent === 'current');
    state.loadStatus.update(NO_STATUS);
    applySteps(steps);
    repoRootsAdder?.setSuggestions(suggestions);
  } catch (reason) {
    if (sequenceAtStart !== loadSequence) return;
    state.loadStatus.update({ tone: 'error', text: `The checklist could not load: ${requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS)} It loads again once the server answers. If it stays like this, check the terminal running Glimmervoid, or run glimmervoid doctor.` });
  } finally {
    if (sequenceAtStart === loadSequence) state.isLoading.update(false);
  }
}

function isChecklistShown(): boolean {
  return checklistEl !== null && !checklistEl.hidden && checklistEl.isConnected;
}

function rescanWhenAgentMissing() {
  if (document.visibilityState !== 'visible' || state.steps.peek().agent !== 'current' || !isChecklistShown()) return;
  if (performance.now() - lastAutoRescanAtMs < AUTO_RESCAN_GAP_MS) return;
  lastAutoRescanAtMs = performance.now();
  void loadFirstRunState({ rescanAgents: true });
}

function ensureChecklist(): HTMLElement {
  if (checklistEl) return checklistEl;
  checklistEl = createFirstRunChecklist(state, actions, { repoRootsAdder: repoRootsAdderElement() });
  onCloneJobsSettled(refreshFirstRunChecklist);
  document.addEventListener('visibilitychange', rescanWhenAgentMissing);
  window.addEventListener('focus', rescanWhenAgentMissing);
  return checklistEl;
}

export function showFirstRunChecklist(host: HTMLElement, isShown: boolean) {
  if (!isShown) {
    if (checklistEl?.parentElement === host && !checklistEl.hidden) checklistEl.hidden = true;
    return;
  }
  const checklist = ensureChecklist();
  const wasShownHere = !checklist.hidden && checklist.parentElement === host;
  if (checklist.parentElement !== host) host.append(checklist);
  checklist.hidden = false;
  if (wasShownHere) return;
  if (state.steps.peek().repoRoots === 'current') renewHostReadyRows();
  void loadFirstRunState({ rescanAgents: false });
}

export function refreshFirstRunChecklist() {
  if (!isChecklistShown()) return;
  void loadFirstRunState({ rescanAgents: false });
}
