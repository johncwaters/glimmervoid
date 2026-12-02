import { For, Match, Show, Switch, createMemo } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { isPhoneLayout } from '../form-factor.ts';
import { clock } from '#shared/clock.ts';
import { lastPathSegment } from '../add-session-core.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { CopyButton } from '../ui/CopyButton.tsx';
import { Pressable } from '../ui/Pressable.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import { mountIsland } from '../ui/island.ts';
import { agentStepLeadText, chosenRepoOf, clampedBracketSides, firstShownRepoPath, foundReposText, isRepoFilterOffered, repoListHintOf, repoRowAgeText, setupStepRowsOf, shownRepoChoices, statusLineClassOf } from './first-run-checklist-core.ts';
import type { SetupStepRow } from './first-run-checklist-core.ts';
import type { FirstRunActions, FirstRunChecklistState, FirstRunParts } from './first-run-checklist-state.ts';
import { FirstRunMark } from './FirstRunMark.tsx';
import { FirstRunStart } from './FirstRunStart.tsx';

const AGENT_INSTALL_COMMAND = 'npm install -g @anthropic-ai/claude-code';
const SAMPLE_NOTIFICATION_TEXT = 'auth-refactor needs attention';

type ChecklistProps = { state: FirstRunChecklistState; actions: FirstRunActions; parts: FirstRunParts };

function StepIcon(props: { state: SetupStepRow['state'] }): JSX.Element {
  return (
    <Switch>
      <Match when={props.state === 'done'}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="Done"><circle cx="12" cy="12" r="10" /><path d="M7.5 12.5l3 3 6-6.5" /></svg>
      </Match>
      <Match when={props.state === 'current'}>
        <svg width="18" height="18" viewBox="0 0 24 24" role="img" aria-label="Needed"><path d="M12 3l9 9-9 9-9-9z" fill="currentColor" /></svg>
      </Match>
      <Match when={props.state === 'upcoming'}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" role="img" aria-label="Not started"><circle cx="12" cy="12" r="10" /></svg>
      </Match>
    </Switch>
  );
}

function SetupStep(props: { row: SetupStepRow; children: JSX.Element }): JSX.Element {
  return (
    <li class="first-run-step" data-state={props.row.state} aria-current={props.row.state === 'current' ? 'step' : undefined}>
      <div class="first-run-step-head">
        <span class="first-run-step-icon"><StepIcon state={props.row.state} /></span>
        <span class="first-run-step-title">{props.row.title}</span>
        <Show when={props.row.summary}><span class="first-run-step-summary">{props.row.summary}</span></Show>
      </div>
      <Show when={props.row.state === 'current'}>
        <div class="first-run-step-body">{props.children}</div>
      </Show>
    </li>
  );
}

function AgentStepBody(props: ChecklistProps): JSX.Element {
  return (
    <>
      <p class="first-run-step-text">{agentStepLeadText(isPhoneLayout())}</p>
      <div class="first-run-command-row">
        <code class="first-run-command">{AGENT_INSTALL_COMMAND}</code>
        <Show when={navigator.clipboard?.writeText}><CopyButton text={() => AGENT_INSTALL_COMMAND} /></Show>
      </div>
      <div class="first-run-step-actions">
        <Button variant="primary" label="Rescan" disabled={props.state.isLoading.read()} onClick={() => props.actions.rescan()} />
      </div>
      <Show when={props.state.hasRescanFoundNoAgent.read()}>
        <p class="first-run-step-hint">Still missing after a rescan? Restart Glimmervoid from a terminal where the command runs. Other terminal agents go under customAgents.</p>
      </Show>
    </>
  );
}

function NotificationsStepBody(props: ChecklistProps): JSX.Element {
  return (
    <>
      <p class="first-run-step-text">Know when a session needs you.</p>
      <div class="first-run-sample-notification" aria-hidden="true">
        <FirstRunMark class="first-run-sample-mark" clampedSides={[]} />
        <span>{SAMPLE_NOTIFICATION_TEXT}</span>
      </div>
      <div class="first-run-step-actions">
        <Button variant="primary" label="Allow notifications" disabled={props.state.isAskingNotifications.read()} onClick={() => props.actions.answerNotifications('allow')} />
        <Button variant="quiet" label="Skip" onClick={() => props.actions.answerNotifications('skip')} />
      </div>
    </>
  );
}

function ChooseRepoStepBody(props: ChecklistProps): JSX.Element {
  const listing = createMemo(() => shownRepoChoices(props.state.repoChoices.read(), props.state.repoQuery.read()));
  const chooseFirstShownOnEnter = (event: KeyboardEvent) => {
    const firstPath = firstShownRepoPath(props.state.repoChoices.peek(), props.state.repoQuery.peek());
    if (event.key === 'Enter' && firstPath !== null) props.actions.chooseRepo(firstPath);
  };
  return (
    <>
      <p class="first-run-step-text">Pick the repo your first session works in. Latest activity first.</p>
      <Show when={isRepoFilterOffered(props.state.repoChoices.read())}>
        <TextInput type="search" placeholder="Filter repos" label="Filter repos" value={props.state.repoQuery.read()} onInput={(query) => props.state.repoQuery.update(query)} onKeyDown={chooseFirstShownOnEnter} />
      </Show>
      <div class="first-run-repo-list">
        <For each={listing().shown} keyed={(choice) => choice.path}>
          {(choice) => (
            <Pressable class="first-run-repo-row" onClick={() => props.actions.chooseRepo(choice().path)}>
              <span class="first-run-repo-name">{choice().name}</span>
              <span class="first-run-repo-root">{lastPathSegment(choice().root)}</span>
              <span class="first-run-repo-age">{repoRowAgeText(choice(), clock.nowMs())}</span>
            </Pressable>
          )}
        </For>
      </div>
      <p class="first-run-step-hint" hidden={repoListHintOf(listing().shown.length, listing().moreCount) === ''}>{repoListHintOf(listing().shown.length, listing().moreCount)}</p>
    </>
  );
}

function FirstRunChecklist(props: ChecklistProps): JSX.Element {
  const chosenRepo = createMemo(() => chosenRepoOf(props.state.repoChoices.read(), props.state.chosenRepoPath.read()));
  const rows = createMemo(() => setupStepRowsOf({
    steps: props.state.steps.read(),
    agentSummary: props.state.agentSummary.read(),
    repoRoots: props.state.repoRoots.read(),
    notificationChoice: props.state.notificationChoice.read(),
    chosenRepoName: chosenRepo()?.name ?? '',
    isRepoAdded: props.state.isRepoAdded.read(),
  }));
  const foundText = createMemo(() => foundReposText(props.state.repoChoices.read()));
  return (
    <>
      <div class="first-run-lockup">
        <FirstRunMark class="first-run-mark" clampedSides={clampedBracketSides(props.state.steps.read(), props.state.isStarting.read())} />
        <span class="first-run-wordmark">GLIMMERVOID</span>
      </div>
      <p class="first-run-found" hidden={foundText() === ''}>{foundText()}</p>
      <ol class="first-run-steps">
        <For each={rows()} keyed={(row) => row.key}>
          {(row) => (
            <SetupStep row={row()}>
              <Switch>
                <Match when={row().key === 'agent'}><AgentStepBody state={props.state} actions={props.actions} parts={props.parts} /></Match>
                <Match when={row().key === 'repoRoots'}>{props.parts.repoRootsAdder}{props.state.hostReadyRows.read()}</Match>
                <Match when={row().key === 'notifications'}><NotificationsStepBody state={props.state} actions={props.actions} parts={props.parts} /></Match>
                <Match when={row().key === 'chooseRepo'}><ChooseRepoStepBody state={props.state} actions={props.actions} parts={props.parts} /></Match>
                <Match when={row().key === 'start'}><FirstRunStart state={props.state} actions={props.actions} chosenRepo={chosenRepo()} /></Match>
              </Switch>
            </SetupStep>
          )}
        </For>
      </ol>
      <ActionStatusLine class={statusLineClassOf('first-run-load-status', props.state.loadStatus.read().tone)} tone={props.state.loadStatus.read().tone} text={props.state.loadStatus.read().text} />
    </>
  );
}

export function createFirstRunChecklist(state: FirstRunChecklistState, actions: FirstRunActions, parts: FirstRunParts): HTMLElement {
  const section = document.createElement('section');
  section.className = 'first-run-checklist';
  section.setAttribute('aria-label', 'Glimmervoid setup');
  mountIsland(section, () => <FirstRunChecklist state={state} actions={actions} parts={parts} />, { lifecycleHost: document.documentElement });
  return section;
}
