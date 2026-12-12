import type { OnboardingStepReport } from '#shared/contracts/control-messages.ts';
import { SHELL_AGENT_ID, decideAgentAvailability, decideAgentPicker } from '../session-card/agent-core.ts';
import type { ScannedProject } from '../add-session-core.ts';
import { filterRows, lastPathSegment } from '../add-session-core.ts';
import { HOME_FOLDER_LABEL } from '#shared/home-folder-label.ts';
import { elapsedText } from '#shared/display-text.ts';
import type { BrandMarkSide } from '#shared/brand-mark.ts';

type FirstRunStepState = 'done' | 'current' | 'upcoming';

type FirstRunSteps = { agent: FirstRunStepState; repoRoots: FirstRunStepState; notifications: FirstRunStepState; chooseRepo: FirstRunStepState; start: FirstRunStepState };

type NotificationChoice = 'on' | 'off' | 'ask';

const UPCOMING_STEPS: FirstRunSteps = { agent: 'upcoming', repoRoots: 'upcoming', notifications: 'upcoming', chooseRepo: 'upcoming', start: 'upcoming' };

function stepStateFor(stepNumber: number, currentStepNumber: number): FirstRunStepState {
  if (stepNumber < currentStepNumber) return 'done';
  if (stepNumber === currentStepNumber) return 'current';
  return 'upcoming';
}

function isShellAgent(agent: unknown): boolean {
  return (agent as { id?: unknown } | null)?.id === SHELL_AGENT_ID;
}

function listedAgents(agentListing: unknown): unknown[] {
  if (typeof agentListing !== 'object' || agentListing === null) return [];
  const agents = (agentListing as { agents?: unknown }).agents;
  return Array.isArray(agents) ? agents : [];
}

function withoutShell(agentListing: unknown): unknown {
  if (typeof agentListing !== 'object' || agentListing === null) return agentListing;
  const reply = agentListing as { agents?: unknown };
  if (!Array.isArray(reply.agents)) return agentListing;
  return { ...reply, agents: listedAgents(reply).filter((agent) => !isShellAgent(agent)) };
}

type FirstRunProgress = { hasAgent: boolean; hasGitCheckout: boolean; notificationChoice: NotificationChoice; hasChosenRepo: boolean; hasStarted: boolean };

function currentStepNumberFor({ hasAgent, hasGitCheckout, notificationChoice, hasChosenRepo, hasStarted }: FirstRunProgress): number {
  if (!hasAgent) return 1;
  if (!hasGitCheckout) return 2;
  if (notificationChoice === 'ask') return 3;
  if (!hasChosenRepo) return 4;
  if (!hasStarted) return 5;
  return 6;
}

function decideFirstRunSteps({ agentListing, ...progress }: Omit<FirstRunProgress, 'hasAgent'> & { agentListing: unknown }): FirstRunSteps {
  const hasAgent = decideAgentAvailability(withoutShell(agentListing)).canSpawn;
  const currentStepNumber = currentStepNumberFor({ hasAgent, ...progress });
  return {
    agent: stepStateFor(1, currentStepNumber),
    repoRoots: stepStateFor(2, currentStepNumber),
    notifications: stepStateFor(3, currentStepNumber),
    chooseRepo: stepStateFor(4, currentStepNumber),
    start: stepStateFor(5, currentStepNumber),
  };
}

function notificationChoiceSummary(notificationChoice: NotificationChoice): string {
  return notificationChoice === 'on' ? 'On' : 'Off';
}

function reportedStepStates(steps: FirstRunSteps): ReadonlyArray<readonly [OnboardingStepReport['step'], FirstRunStepState]> {
  return [
    ['agent', steps.agent],
    ['repo_roots', steps.repoRoots],
    ['notifications', steps.notifications],
    ['first_session', steps.start],
  ];
}

function onboardingStepReportKey({ step, state }: OnboardingStepReport): string {
  return `${step}:${state}`;
}

function decideOnboardingStepReports(reportedStepKeys: ReadonlySet<string>, steps: FirstRunSteps): OnboardingStepReport[] {
  const reports: OnboardingStepReport[] = [];
  for (const [reportedStep, state] of reportedStepStates(steps)) {
    if (state === 'upcoming') continue;
    const report = { step: reportedStep, state };
    if (!reportedStepKeys.has(onboardingStepReportKey(report))) reports.push(report);
  }
  return reports;
}

function agentSummaryText(agentListing: unknown): string {
  const agents = listedAgents(agentListing).filter((agent) => !isShellAgent(agent));
  return decideAgentPicker(agents).options.map((agentOption) => agentOption.label).join(', ');
}

function firstRunAgentChoices(agentListing: unknown): { options: { id: string; label: string }[]; selectedId: string } {
  const { options, selectedId } = decideAgentPicker(listedAgents(agentListing).filter((agent) => !isShellAgent(agent)));
  return { options, selectedId };
}

function gitRepoCountText(gitRepoCount: number): string {
  return gitRepoCount === 1 ? '1 git repo' : `${gitRepoCount} git repos`;
}

type RepoChoice = ScannedProject & { root: string; hasCommits: boolean };

const SHOWN_REPO_CHOICES = 5;

function gitRepoChoicesIn(directories: readonly { root: string; projects: readonly (ScannedProject & { isGit?: boolean; hasCommits?: boolean })[] }[]): RepoChoice[] {
  const choices = directories.flatMap(({ root, projects }) => projects.filter((project) => project.isGit === true).map(({ name, path, lastActivityMs, hasCommits }) => ({ name, path, lastActivityMs, root, hasCommits: hasCommits === true })));
  return choices.sort((first, second) => (second.lastActivityMs ?? 0) - (first.lastActivityMs ?? 0));
}

function shownRepoChoices(choices: readonly RepoChoice[], query: string): { shown: RepoChoice[]; moreCount: number } {
  const matching = filterRows(choices, query);
  return { shown: matching.slice(0, SHOWN_REPO_CHOICES), moreCount: Math.max(0, matching.length - SHOWN_REPO_CHOICES) };
}

function lastActivityText(lastActivityMs: number | undefined, nowMs: number): string {
  if (lastActivityMs === undefined) return '';
  return elapsedText(nowMs - lastActivityMs, { rounding: 'floor', wording: 'abbreviated', suffix: ' ago', justNowBelowSeconds: 60 });
}

function foundReposText(choices: readonly RepoChoice[]): string {
  if (choices.length === 0) return '';
  const roots = [...new Set(choices.map((choice) => lastPathSegment(choice.root)))];
  const repoWord = choices.length === 1 ? 'repo' : 'repos';
  return `${choices.length} ${repoWord} in ${roots.join(', ')}`;
}

const BRACKET_SIDE_BY_STEP = [['agent', 'top'], ['chooseRepo', 'right'], ['notifications', 'bottom'], ['start', 'left']] as const satisfies readonly (readonly [keyof FirstRunSteps, BrandMarkSide])[];

function clampedBracketSides(steps: FirstRunSteps, isStarting: boolean): BrandMarkSide[] {
  return BRACKET_SIDE_BY_STEP.filter(([step]) => steps[step] === 'done' || (step === 'start' && isStarting)).map(([, side]) => side);
}

type SetupStepKey = keyof FirstRunSteps;
type SetupStepRow = { key: SetupStepKey; title: string; state: FirstRunStepState; summary: string };
type SetupStepFacts = { steps: FirstRunSteps; agentSummary: string; repoRoots: readonly string[]; notificationChoice: NotificationChoice; chosenRepoName: string; isRepoAdded: boolean };

function setupStepRowsOf({ steps, agentSummary, repoRoots, notificationChoice, chosenRepoName, isRepoAdded }: SetupStepFacts): SetupStepRow[] {
  const isRepoRootsShown = steps.repoRoots === 'current' || isRepoAdded;
  const rows: Omit<SetupStepRow, 'title'>[] = [
    { key: 'agent', state: steps.agent, summary: agentSummary },
    ...(isRepoRootsShown ? [{ key: 'repoRoots' as const, state: steps.repoRoots, summary: repoRoots.join(', ') }] : []),
    { key: 'notifications', state: steps.notifications, summary: notificationChoiceSummary(notificationChoice) },
    { key: 'chooseRepo', state: steps.chooseRepo, summary: chosenRepoName },
    { key: 'start', state: steps.start, summary: '' },
  ];
  return rows.map((row, index) => ({ ...row, title: `${index + 1}. ${SETUP_STEP_TITLES[row.key]}`, summary: row.state === 'done' ? row.summary : '' }));
}

const SETUP_STEP_TITLES: Readonly<Record<SetupStepKey, string>> = { agent: 'Agent CLI', repoRoots: 'Add a repository', notifications: 'Notifications', chooseRepo: 'Choose a repo', start: 'Start a session' };

function chosenRepoOf(choices: readonly RepoChoice[], chosenPath: string | null): RepoChoice | null {
  const picked = choices.find((choice) => choice.path === chosenPath);
  if (picked) return picked;
  return choices.length === 1 ? choices[0] : null;
}

function repoListHintOf(shownCount: number, moreCount: number): string {
  if (shownCount === 0) return 'No repo matches.';
  if (moreCount > 0) return `${moreCount} more, type to filter`;
  return '';
}

function isRepoFilterOffered(choices: readonly RepoChoice[]): boolean {
  return choices.length > SHOWN_REPO_CHOICES;
}

function firstShownRepoPath(choices: readonly RepoChoice[], query: string): string | null {
  return shownRepoChoices(choices, query).shown[0]?.path ?? null;
}

function repoRowAgeText(choice: RepoChoice, nowMs: number): string {
  return choice.hasCommits ? lastActivityText(choice.lastActivityMs, nowMs) : 'no commits';
}

type AgentChoiceView = { options: { id: string; label: string }[]; pickedId: string; isPicker: boolean; withText: string };

function agentChoiceViewOf(agentListing: unknown, chosenAgentId: string | null): AgentChoiceView {
  const { options, selectedId } = firstRunAgentChoices(agentListing);
  const pickedId = options.some((option) => option.id === chosenAgentId) && chosenAgentId !== null ? chosenAgentId : selectedId;
  return { options, pickedId, isPicker: options.length >= 2, withText: `With ${options[0]?.label ?? 'your agent'}.` };
}

const FIRST_TASKS = [
  { label: 'Map this repo on a board', scope: 'Reads only. Draws the map on a board here.', prompt: 'Map this repository on a new Glimmervoid whiteboard: one box per top-level module with its role in one line, wired by the imports between them. Read only; change no files. When the map is done, tell me in two lines where a newcomer should start reading.' },
  { label: 'Find and fix one small bug', scope: 'edits', prompt: 'Find one small, real bug in this repository and fix it with the smallest change. Run the tests that cover it. Push nothing; show me the diff and the test output when done.' },
  { label: 'Explain one module to me', scope: 'Reads only. Asks you one question at the end.', prompt: 'Pick the module of this repository a newcomer most needs to understand and explain it to me: what it does, what calls it, and the one thing most likely to surprise me. Read only; change no files. End by asking me one question about what I want to do next.' },
] as const;

type FirstTask = (typeof FIRST_TASKS)[number];

const EDIT_SCOPE_TEXT = { inWorktree: 'Edits a copy of the repo on a new branch. Nothing is pushed.', inPlace: 'Edits the files in this folder. Nothing is pushed.' } as const;
const WORKPLACE_TEXT = { inWorktree: 'It works on a new branch in its own worktree. Your checkout is untouched.', inPlace: 'This repo has no commits yet, so the session works in this folder directly.' } as const;

function workplaceOf(repo: RepoChoice): keyof typeof WORKPLACE_TEXT {
  return repo.hasCommits ? 'inWorktree' : 'inPlace';
}

function workplaceText(repo: RepoChoice): string {
  return WORKPLACE_TEXT[workplaceOf(repo)];
}

function taskScopeText(task: FirstTask, repo: RepoChoice): string {
  return task.scope === 'edits' ? EDIT_SCOPE_TEXT[workplaceOf(repo)] : task.scope;
}

function agentStepLeadText(isPhone: boolean): string {
  return isPhone ? 'No agent found on PATH of the machine running Glimmervoid.' : 'No agent found on PATH.';
}

type StatusTone = 'busy' | 'error';

const STATUS_TONE_CLASS: Readonly<Record<StatusTone, string>> = { busy: 'text-text-muted', error: 'text-state-failed' };

function statusLineClassOf(baseClass: string, tone: StatusTone | null): string {
  return tone === null ? baseClass : `${baseClass} text-meta ${STATUS_TONE_CLASS[tone]}`;
}

function hasGitCheckoutIn(directories: readonly { projects: readonly { isGit?: boolean }[] }[]): boolean {
  return directories.some((directory) => directory.projects.some((project) => project.isGit === true));
}

function rootsToAutoSave(hasGitCheckout: boolean, suggestions: readonly { path: string; label: string; gitRepoCount: number }[]): string[] {
  if (hasGitCheckout) return [];
  return suggestions.filter((suggestion) => suggestion.gitRepoCount > 0 && suggestion.label !== HOME_FOLDER_LABEL).map((suggestion) => suggestion.path);
}

export { agentChoiceViewOf, agentStepLeadText, chosenRepoOf, firstShownRepoPath, clampedBracketSides, hasGitCheckoutIn, isRepoFilterOffered, decideFirstRunSteps, gitRepoChoicesIn, shownRepoChoices, foundReposText, decideOnboardingStepReports, onboardingStepReportKey, agentSummaryText, gitRepoCountText, repoListHintOf, repoRowAgeText, rootsToAutoSave, setupStepRowsOf, statusLineClassOf, taskScopeText, workplaceText, FIRST_TASKS, UPCOMING_STEPS };
export type { FirstRunSteps, NotificationChoice, RepoChoice, SetupStepRow, StatusTone };
