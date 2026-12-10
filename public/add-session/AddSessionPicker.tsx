import { For, Show, createEffect, createMemo, flush, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { clock } from '#shared/clock.ts';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { ApprovedPackLauncher } from '#shared/contracts/control/pack-messages.ts';
import { STATES } from '#shared/states.ts';
import { DEFAULT_REPLY_TIMEOUT_MS, requestFailureText } from '../action-status.ts';
import type { LiveSession } from '../add-session-core.ts';
import { agentAccountSummary, agentAccountsOf, onAgentAccountsChanged, refreshAgentAccounts } from '../agent-logins.ts';
import { needsAttention } from '../attention-core.ts';
import { markAsNotCredential } from '../dom-helpers.ts';
import { cloneJobOf, cloneJobStatusText, isCloneJobUnsettled, onCloneJobsChanged, requestGithubRepos, requestRepositoryClones } from '../onboarding/clone-jobs.ts';
import { createRepoRootsAdder } from '../onboarding/RepoRootsAdder.tsx';
import { addSessionRefusalText, revealAddedSession } from '../session-actions.ts';
import { paintAgentChoiceMark } from '../session-card/agent-mark.ts';
import { sessionUIs } from '../session-card/card-registry.ts';
import { suggestSessionName } from '../session-card/naming.ts';
import addSessionAction, {
  listAddSessionAgents,
  listStartPicks,
  requestAddSessionSettings,
  runStudioAddSession,
  scanRepoRoots,
} from '../state/actions/add-session.ts';
import openIssueSessionAction from '../state/actions/open-issue-session.ts';
import packLaunchAction from '../state/actions/pack-launch.ts';
import { packsSnapshot, watchPacksCollection } from '../state/collections/packs.ts';
import { hasPendingLaunch, watchPendingLaunches } from '../state/collections/sessions.ts';
import { settingsPayloadSnapshot } from '../state/collections/settings.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Combobox } from '../ui/Combobox.tsx';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { AddSessionSlotList } from './AddSessionSlotList.tsx';
import {
  accountSlotListboxOf,
  addSessionDisplayOf,
  agentSlotListboxOf,
  applyAccountsChanged,
  applyAgentsLoadError,
  applyAgentsListed,
  applyBackToModels,
  applyBackToProjects,
  applyFindInput,
  applyFindKeydown,
  applyFolderPathInput,
  applyGithubReposReply,
  applyAgentsBroadcast,
  applyLiveSettingsPayload,
  applyPickAccount,
  applyPickAgent,
  applyPickEffort,
  applyPickModelOption,
  applyPickProjectOption,
  applyReopenSlot,
  applyRepoScanError,
  applyRepoScanReply,
  applySettingsLoadError,
  applySettingsMessage,
  applyStartPicksReply,
  applyToggleWorkspaceRepo,
  applyWorkBusy,
  applyWorkIdle,
  applyWorkspaceFindInput,
  beginAgentsLoad,
  beginRepoScan,
  beginSettingsLoad,
  buildPackLaunchSubmission,
  buildStartSubmission,
  createInitialAddSessionState,
  decideActionOutcome,
  decideCloneJobProgress,
  decideFocusTarget,
  decidePathKeydown,
  effortSlotListboxOf,
  modelSlotComboboxOf,
  projectSlotComboboxOf,
  refocusTransition,
  workspaceComboboxOf,
} from './add-session-picker-core.ts';
import type { AddSessionRequestPayload, AddSessionSlot, AddSessionTransition, GithubRepo, WorkspaceRepoOption } from './add-session-picker-core.ts';

interface AddSessionPickerOptions {
  onStarted: () => void;
  onCancel?: () => void;
  onStudioStarted?: ((mainId: string) => void) | null;
  studioRepoDir?: string | null;
}

interface AddSessionPickerHandle {
  refresh: () => void;
  applyLiveSettings: () => void;
  applyAgentsBroadcast: (message: ServerMessage) => void;
}

interface AddSessionPickerProps extends AddSessionPickerOptions {
  dialog: HTMLElement;
  onHandle: (handle: AddSessionPickerHandle) => void;
}

function readLiveSessions(): LiveSession[] {
  return [...sessionUIs.values()].map((ui) => ({
    path: ui.path,
    isRunning: ui.currentState === STATES.RUNNING,
    isWaiting: needsAttention({ state: ui.currentState, unseenOutcome: ui.unseenOutcome }),
  }));
}

const ACTION_DISPATCH_BY_TYPE: Record<
  AddSessionRequestPayload['requestType'],
  (request: AddSessionRequestPayload, isStudio: boolean) => ReturnType<typeof addSessionAction>
> = {
  'add-session': (request, isStudio) => {
    const payload = { ...(request.message as { name: string; path: string }), timeoutMs: request.timeoutMs };
    return isStudio ? runStudioAddSession({ ...payload, studio: true }) : addSessionAction(payload);
  },
  'pack-launch': (request) => packLaunchAction({ ...(request.message as { pack: string; launcherId: string }), timeoutMs: request.timeoutMs }),
  'open-issue-session': (request) => openIssueSessionAction({ ...(request.message as { path: string; issueNumber: number }), timeoutMs: request.timeoutMs }),
};

function isClickOfEarlierPress(event: MouseEvent): boolean {
  return event.detail > 1;
}

function dispatchActionRequest(request: AddSessionRequestPayload, isStudio: boolean) {
  return ACTION_DISPATCH_BY_TYPE[request.requestType](request, isStudio);
}

function focusElementByTarget(
  target: ReturnType<typeof decideFocusTarget>,
  refs: {
    dialog: HTMLElement;
    findInput?: HTMLInputElement;
    listEl?: HTMLElement;
    workspaceFindInput?: HTMLInputElement;
    pathInput?: HTMLInputElement;
    confirmBtn?: HTMLButtonElement;
  },
): void {
  const focusByTarget: Record<ReturnType<typeof decideFocusTarget>, () => void> = {
    none: () => {},
    dialog: () => refs.dialog.focus(),
    find: () => refs.findInput?.focus(),
    'selected-row': () => {
      const picked = refs.listEl?.querySelector<HTMLElement>('.add-session-row[aria-selected="true"]');
      (picked ?? refs.listEl?.querySelector<HTMLElement>('.add-session-row:not(:disabled)'))?.focus();
    },
    'workspace-find': () => refs.workspaceFindInput?.focus(),
    path: () => refs.pathInput?.focus(),
    confirm: () => refs.confirmBtn?.focus(),
  };
  focusByTarget[target]();
}

function AddSessionPicker(props: AddSessionPickerProps): JSX.Element {
  const isStudio = props.onStudioStarted !== null && props.onStudioStarted !== undefined;
  const pickerState = createSyncedSignal(createInitialAddSessionState({ isStudio, studioRepoDir: props.studioRepoDir ?? null }));
  const externalVersion = createSyncedSignal(0);

  let pickEl: HTMLDivElement | undefined;
  let findInputEl: HTMLInputElement | undefined;
  let listEl: HTMLElement | undefined;
  let workspacePanelEl: HTMLDivElement | undefined;
  let workspaceFindInputEl: HTMLInputElement | undefined;
  let folderPanelEl: HTMLDivElement | undefined;
  let pathInputEl: HTMLInputElement | undefined;
  let launchersEl: HTMLFieldSetElement | undefined;
  let confirmBtnEl: HTMLButtonElement | undefined;
  let agentMarkEl: HTMLSpanElement | undefined;
  let repoRootsHostEl: HTMLDivElement | undefined;
  const wordElements = new Set<HTMLButtonElement>();

  const bumpExternal = () => externalVersion.update((count) => count + 1);
  const focusCurrent = () => focusElementByTarget(
    decideFocusTarget(pickerState.peek(), document.documentElement.dataset.layout === 'phone'),
    { dialog: props.dialog, findInput: findInputEl, listEl, workspaceFindInput: workspaceFindInputEl, pathInput: pathInputEl, confirmBtn: confirmBtnEl },
  );
  const isFocusAdrift = () => {
    const focused = document.activeElement;
    return focused === null || focused === document.body || focused === props.dialog || (focused instanceof HTMLButtonElement && wordElements.has(focused));
  };

  const applyTransition = (transition: AddSessionTransition, shouldFlush: boolean): void => {
    pickerState.update(transition.state);
    if (shouldFlush) flush();
    switch (transition.postAction) {
      case 'none':
        return;
      case 'focus':
        focusCurrent();
        return;
      case 'focus-start':
        queueMicrotask(() => confirmBtnEl?.focus());
        return;
    }
  };

  const settleWork = (errorText?: string): void => {
    pickerState.update((current) => applyWorkIdle(current, errorText));
    flush();
    if (props.dialog.isConnected && isFocusAdrift()) applyTransition(refocusTransition(pickerState.peek()), false);
  };

  const runRequest = (request: AddSessionRequestPayload): void => {
    pickerState.update((current) => applyWorkBusy(current, 'Starting the session'));
    void dispatchActionRequest(request, isStudio)
      .then((outcome) => {
        const startDecision = decideActionOutcome(outcome, addSessionRefusalText);
        if (startDecision.kind === 'refused') {
          pickerState.update((current) => applyWorkIdle(current, startDecision.errorText));
          return;
        }
        props.onStarted();
        const revealStarted = isStudio && request.requestType === 'add-session'
          ? (sessionId: string | null) => { if (sessionId) props.onStudioStarted?.(sessionId); }
          : revealAddedSession;
        revealStarted(startDecision.sessionId);
      })
      .finally(() => {
        settleWork();
      });
  };

  const cloneThenSubmit = async (repo: GithubRepo): Promise<void> => {
    pickerState.update((current) => applyWorkBusy(current, `Cloning ${repo.fullName}`));
    const failure = isCloneJobUnsettled(cloneJobOf(repo.cloneUrl)) ? null : await requestRepositoryClones([repo.cloneUrl]);
    if (failure !== null) {
      settleWork(failure);
      return;
    }
    const stopWatching = onCloneJobsChanged(followClone);
    followClone();
    function followClone() {
      if (!props.dialog.isConnected) {
        stopWatching();
        return;
      }
      const job = cloneJobOf(repo.cloneUrl);
      const step = decideCloneJobProgress(repo.fullName, job, isCloneJobUnsettled(job), cloneJobStatusText(job));
      switch (step.kind) {
        case 'busy':
          pickerState.update((current) => applyWorkBusy(current, step.statusText));
          return;
        case 'done':
          stopWatching();
          pickerState.update((current) => applyWorkIdle(current));
          submitCurrent();
          return;
        case 'failed':
          stopWatching();
          settleWork(step.errorText);
          return;
      }
    }
  };

  const executeSubmission = (decision: ReturnType<typeof buildStartSubmission>): void => {
    switch (decision.kind) {
      case 'noop':
        return;
      case 'error':
        pickerState.update(decision.state);
        return;
      case 'clone-then-submit':
        pickerState.update(decision.state);
        void cloneThenSubmit(decision.repo);
        return;
      case 'request':
        pickerState.update(decision.state);
        runRequest(decision.request);
        return;
    }
  };

  const submitCurrent = (): void => {
    const state = pickerState.peek();
    executeSubmission(buildStartSubmission(state, {
      accounts: agentAccountsOf(state.selectedAgentId),
      readCloneJob: cloneJobOf,
      suggestName: suggestSessionName,
      defaultTimeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
      hasPendingLaunch: hasPendingLaunch(),
    }));
  };

  const fillProjectList = () => {
    const started = beginRepoScan(pickerState.peek());
    pickerState.update(started.state);
    return scanRepoRoots()
      .then((message) => {
        pickerState.update((current) => applyRepoScanReply(current, started.scanNumber, message, readLiveSessions()));
      })
      .catch((reason: unknown) => {
        pickerState.update((current) => applyRepoScanError(current, started.scanNumber, requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS)));
      });
  };

  const loadAgents = () => {
    const started = beginAgentsLoad(pickerState.peek());
    pickerState.update(started.state);
    return listAddSessionAgents(isStudio)
      .then((message) => {
        applyTransition(
          applyAgentsListed(pickerState.peek(), started.loadNumber, message, readLiveSessions(), agentAccountsOf, isFocusAdrift()),
          true,
        );
      })
      .catch((reason: unknown) => {
        applyTransition(
          applyAgentsLoadError(pickerState.peek(), started.loadNumber, requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS), isFocusAdrift()),
          true,
        );
      });
  };

  const loadSettings = () => {
    const started = beginSettingsLoad(pickerState.peek());
    pickerState.update(started.state);
    return requestAddSessionSettings()
      .then((message) => {
        pickerState.update((current) => applySettingsMessage(current, started.loadNumber, message));
      })
      .catch((reason: unknown) => {
        pickerState.update((current) => applySettingsLoadError(current, started.loadNumber, requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS)));
      });
  };

  const refresh = () => {
    void listStartPicks()
      .then((message) => {
        pickerState.update((current) => applyStartPicksReply(current, message, readLiveSessions()));
      })
      .catch(() => {});
    void fillProjectList();
    void requestGithubRepos().then((listing) => {
      if (listing.kind === 'listed') pickerState.update((current) => applyGithubReposReply(current, listing.repos));
    });
    void loadAgents();
    void loadSettings();
  };

  const applyLiveSettings = () => {
    pickerState.update((current) => applyLiveSettingsPayload(current, settingsPayloadSnapshot()));
  };

  const applyAgentsBroadcastMessage = (message: ServerMessage) => {
    applyTransition(applyAgentsBroadcast(pickerState.peek(), message, readLiveSessions(), agentAccountsOf, isFocusAdrift()), true);
  };

  props.onHandle({ refresh, applyLiveSettings, applyAgentsBroadcast: applyAgentsBroadcastMessage });

  const display = createMemo(() => {
    externalVersion.read();
    const state = pickerState.read();
    return addSessionDisplayOf(state, agentAccountsOf(state.selectedAgentId), agentAccountSummary, hasPendingLaunch());
  });
  const agentListbox = createMemo(() => agentSlotListboxOf(pickerState.read()));
  const accountListbox = createMemo(() => {
    externalVersion.read();
    const state = pickerState.read();
    return accountSlotListboxOf(state, agentAccountsOf(state.selectedAgentId));
  });
  const modelCombobox = createMemo(() => modelSlotComboboxOf(pickerState.read()));
  const effortListbox = createMemo(() => effortSlotListboxOf(pickerState.read()));
  const projectCombobox = createMemo(() => {
    externalVersion.read();
    return projectSlotComboboxOf(pickerState.read(), cloneJobOf, cloneJobStatusText, clock.nowMs());
  });
  const workspaceCombobox = createMemo(() => workspaceComboboxOf(pickerState.read()));
  const launchers = createMemo<readonly ApprovedPackLauncher[]>(() => {
    externalVersion.read();
    return packsSnapshot()?.launchers ?? [];
  });

  const repoRootsAdder = createRepoRootsAdder({ onAdded: () => { void fillProjectList(); }, lifecycleHost: props.dialog });

  createEffect(
    () => [display().agentMarkId, display().agentMarkLabel] as const,
    ([markId, markLabel]) => {
      if (agentMarkEl) paintAgentChoiceMark(agentMarkEl, markId, markLabel);
    },
  );
  createEffect(
    () => pickerState.read().scanState,
    (scanState) => {
      if (scanState.kind === 'empty') repoRootsAdder.setSuggestions(scanState.suggestions);
    },
  );
  createEffect(
    () => display().isPickingLocked,
    (isLocked) => {
      const regions = [pickEl, workspacePanelEl, folderPanelEl, launchersEl].filter((el): el is NonNullable<typeof el> => el !== undefined);
      if (isLocked && regions.some((region) => region.contains(document.activeElement))) props.dialog.focus();
      for (const region of regions) region.inert = isLocked;
    },
  );

  onSettled(() => {
    if (repoRootsHostEl) repoRootsHostEl.append(repoRootsAdder.element);
    if (props.studioRepoDir !== null && props.studioRepoDir !== undefined && pathInputEl) {
      pathInputEl.value = props.studioRepoDir;
    }
    const stopAccounts = onAgentAccountsChanged(() => {
      pickerState.update((current) => applyAccountsChanged(current, agentAccountsOf(current.selectedAgentId)));
      bumpExternal();
    });
    const stopClones = onCloneJobsChanged(bumpExternal);
    const stopPacks = watchPacksCollection(bumpExternal);
    const stopLaunches = watchPendingLaunches(bumpExternal);
    refreshAgentAccounts();
    refresh();
    return () => {
      stopAccounts();
      stopClones();
      stopPacks();
      stopLaunches();
    };
  });

  const openSlotFromWord = (slot: AddSessionSlot) => applyTransition(applyReopenSlot(pickerState.peek(), slot), true);
  const registerWord = (element: HTMLButtonElement) => { wordElements.add(element); };

  return (
    <>
      <h2 class="dialog-title" id="add-session-title">What are we working on?</h2>
      <p class="add-session-sentence">
        Start{' '}
        <Pressable
          ref={registerWord}
          class="add-session-word"
          data-slot="agent"
          data-placeholder={display().agentWordPlaceholder}
          disabled={display().agentWordDisabled}
          aria-expanded={display().expandedBySlot.agent}
          onClick={() => openSlotFromWord('agent')}
        >
          <span
            class="agent-mark"
            hidden={display().agentMarkId === null}
            ref={(element) => {
              agentMarkEl = element;
              element.setAttribute('aria-hidden', 'true');
            }}
          />
          <span>{display().agentWordText}</span>
        </Pressable>
        <Show when={display().accountWordShown}>
          {' as '}
          <Pressable
            ref={registerWord}
            class="add-session-word"
            data-slot="account"
            data-placeholder={display().accountWordPlaceholder}
            disabled={display().accountWordDisabled}
            aria-expanded={display().expandedBySlot.account}
            onClick={() => openSlotFromWord('account')}
          >
            {display().accountWordText}
          </Pressable>
        </Show>
        {' on '}
        <Pressable
          ref={registerWord}
          class="add-session-word"
          data-slot="model"
          data-placeholder={display().modelWordPlaceholder}
          disabled={display().modelWordDisabled}
          aria-expanded={display().expandedBySlot.model}
          onClick={() => openSlotFromWord('model')}
        >
          {display().modelWordText}
        </Pressable>
        {' in '}
        <Pressable
          ref={registerWord}
          class="add-session-word add-session-repo-word"
          data-slot="project"
          data-placeholder={display().repoWordPlaceholder}
          disabled={display().repoWordDisabled}
          aria-expanded={display().expandedBySlot.project}
          onClick={() => openSlotFromWord('project')}
        >
          {display().repoWordText}
        </Pressable>
      </p>
      <fieldset
        ref={(element) => { launchersEl = element; }}
        class="add-session-launchers"
        id="add-session-launchers"
        aria-label="Pack launchers"
        hidden={launchers().length === 0}
      >
        <For each={launchers()}>
          {(launcher) => (
            <div class="add-session-launcher">
              <Button
                variant="secondary"
                label={launcher.label}
                disabled={launcher.disabledReason !== null}
                onClick={(event) => {
                  if (isClickOfEarlierPress(event)) return;
                  executeSubmission(buildPackLaunchSubmission(pickerState.peek(), launcher.pack, launcher.id, DEFAULT_REPLY_TIMEOUT_MS, hasPendingLaunch()));
                }}
              />
              <span class="dialog-hint">{launcher.disabledReason ?? `${launcher.agent} in ${launcher.project}`}</span>
            </div>
          )}
        </For>
      </fieldset>
      <div
        ref={(element) => { pickEl = element; }}
        class="add-session-pick"
        id="add-session-pick"
        hidden={display().pickHidden}
        data-slot={display().pickDataSlot}
      >
        <AddSessionSlotList
          slot={display().pickDataSlot}
          slotTitle={display().slotTitle}
          findPlaceholder={display().findPlaceholder}
          listLabel={display().listAriaLabel}
          projectQuery={pickerState.read().queryBySlot.project}
          modelQuery={pickerState.read().queryBySlot.model}
          agents={agentListbox()}
          accounts={accountListbox()}
          models={modelCombobox()}
          efforts={effortListbox()}
          projects={projectCombobox()}
          onFindInput={(query) => pickerState.update((current) => applyFindInput(current, query))}
          onFindKeyDown={(event, hasHighlightedOption) => {
            const transition = applyFindKeydown(pickerState.peek(), event.key, event.isComposing, hasHighlightedOption);
            if (transition === null) return;
            event.preventDefault();
            applyTransition(transition, true);
          }}
          onPickAgent={(option) => applyTransition(applyPickAgent(pickerState.peek(), option.id, agentAccountsOf(option.id)), true)}
          onPickAccount={(option) => applyTransition(applyPickAccount(pickerState.peek(), option.value, agentAccountsOf(pickerState.peek().selectedAgentId)), true)}
          onPickModel={(option) => applyTransition(applyPickModelOption(pickerState.peek(), option), true)}
          onPickEffort={(option) => applyTransition(applyPickEffort(pickerState.peek(), option.effort), true)}
          onBackToModels={() => applyTransition(applyBackToModels(pickerState.peek()), true)}
          onPickProject={(option) => applyTransition(applyPickProjectOption(pickerState.peek(), option), true)}
          onEscape={props.onCancel}
          findInputRef={(element) => { findInputEl = element; }}
          listRef={(element) => { listEl = element; }}
        />
        <div class="add-session-scan flex items-center gap-2">
          <ActionStatusLine
            tone={display().scanStatusTone}
            text={display().scanStatusText}
            class={display().scanStatusClassName}
          />
          <Button
            variant="secondary"
            label="Scan again"
            hidden={display().scanAgainHidden}
            disabled={display().scanAgainDisabled}
            onClick={() => { void fillProjectList(); }}
          />
        </div>
        <div
          ref={(element) => { repoRootsHostEl = element; }}
          class="dialog-repo-roots"
          id="add-session-repo-roots"
          hidden={display().repoRootsHidden}
        >
          <p class="dialog-repo-roots-title" id="add-session-repo-roots-title">Add a repository</p>
          <p class="dialog-repo-roots-desc">Add the folder that holds your git checkouts. Its repos show up right here.</p>
        </div>
      </div>
      <div
        ref={(element) => { workspacePanelEl = element; }}
        class="add-session-panel"
        id="add-session-workspace"
        hidden={display().workspaceHidden}
      >
        <Combobox<WorkspaceRepoOption>
          class="add-session-combobox"
          topClass="add-session-top"
          title={null}
          controlClass="add-session-find-control"
          inputClass="dialog-input add-session-find"
          placeholder="Find a repository"
          listClass="add-session-list"
          listLabel="Workspace repositories"
          listStart={{
            content: (
              <Pressable class="add-session-row add-session-row-back" data-key="back:All projects" onClick={() => applyTransition(applyBackToProjects(pickerState.peek()), true)}>
                <span class="add-session-row-chevron" />
                <span class="add-session-row-name">All projects</span>
              </Pressable>
            ),
            optionsClass: 'add-session-list-options',
          }}
          sectionClass="add-session-list-label"
          sections={workspaceCombobox().sections}
          optionKey={(option) => option.key}
          optionText={(option) => option.name}
          optionClass={() => 'add-session-row'}
          renderOption={(option) => (
            <>
              <span class="add-session-row-tick" />
              <span class="add-session-row-name">{option.name}</span>
            </>
          )}
          picked={null}
          pickedMany={workspaceCombobox().picked}
          query={pickerState.read().workspaceQuery}
          onQueryChange={(query) => pickerState.update((current) => applyWorkspaceFindInput(current, query))}
          onPick={(option) => pickerState.update((current) => applyToggleWorkspaceRepo(current, option.path))}
          onEscape={props.onCancel}
          inputRef={(element) => { workspaceFindInputEl = markAsNotCredential(element); }}
        />
      </div>
      <div
        ref={(element) => { folderPanelEl = element; }}
        class="add-session-panel"
        id="add-session-folder"
        hidden={display().folderHidden}
      >
        <div class="add-session-top">
          <input
            ref={(element) => { pathInputEl = markAsNotCredential(element); }}
            type="text"
            class="dialog-input"
            id="add-session-path"
            placeholder="Full path to the folder"
            autocomplete="off"
            spellcheck={false}
            aria-label="Folder path"
            onInput={(event) => {
              pickerState.update((current) => applyFolderPathInput(current, event.currentTarget.value));
            }}
            onKeyDown={(event) => {
              if (decidePathKeydown(event.key, event.isComposing, event.repeat) === 'submit') submitCurrent();
            }}
          />
        </div>
        <div class="add-session-list" id="add-session-folder-list" role="listbox" aria-label="Folder">
          <Pressable
            class="add-session-row add-session-row-back"
            data-key="back:All projects"
            onClick={() => applyTransition(applyBackToProjects(pickerState.peek()), true)}
          >
            <span class="add-session-row-chevron" />
            <span class="add-session-row-name">All projects</span>
          </Pressable>
        </div>
      </div>
      <Show when={pickerState.read().agentWarning}>
        {(warning) => (
          <p class="dialog-hint dialog-hint-warning" role="status" id={warning().id ?? undefined}>
            {warning().text}
          </p>
        )}
      </Show>
      <Show when={pickerState.read().settingsWarning}>
        {(warning) => (
          <p class="dialog-hint dialog-hint-warning" role="status">
            {warning()}
          </p>
        )}
      </Show>
      <div class="add-session-message">
        <div class="dialog-error" id="add-session-error">
          {pickerState.read().errorText}
        </div>
        <p class="dialog-hint" id="add-session-sign-in" role="status" hidden={display().signInHintHidden}>
          {display().signInHintText}
        </p>
        <p class="dialog-hint" id="add-session-unprotected" hidden={display().unprotectedHintHidden}>
          {display().unprotectedHintText}
        </p>
      </div>
      <div class="dialog-actions add-session-actions" id="add-session-actions">
        <ActionStatusLine
          tone={display().startStatusTone}
          text={display().startStatusText}
          class={display().startStatusClassName}
        />
        <Show when={props.onCancel}>
          {(onCancel) => <Button variant="secondary" label="Cancel" onClick={() => onCancel()()} />}
        </Show>
        <Button
          ref={(element) => { confirmBtnEl = element; }}
          variant="primary"
          label="Start session"
          disabled={display().confirmDisabled}
          onClick={(event) => { if (!isClickOfEarlierPress(event)) submitCurrent(); }}
          onKeyDown={(event) => { if (event.repeat && event.key === 'Enter') event.preventDefault(); }}
        />
      </div>
    </>
  );
}

export function mountAddSessionPicker(dialog: HTMLElement, options: AddSessionPickerOptions): AddSessionPickerHandle {
  const handleBox: { current: AddSessionPickerHandle } = { current: { refresh: () => {}, applyLiveSettings: () => {}, applyAgentsBroadcast: () => {} } };
  mountIsland(dialog, () => (
    <AddSessionPicker
      dialog={dialog}
      onStarted={options.onStarted}
      onCancel={options.onCancel}
      onStudioStarted={options.onStudioStarted}
      studioRepoDir={options.studioRepoDir}
      onHandle={(nextHandle) => { handleBox.current = nextHandle; }}
    />
  ));
  return {
    refresh: () => handleBox.current.refresh(),
    applyLiveSettings: () => handleBox.current.applyLiveSettings(),
    applyAgentsBroadcast: (message) => handleBox.current.applyAgentsBroadcast(message),
  };
}
