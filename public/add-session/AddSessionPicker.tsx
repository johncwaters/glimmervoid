import { For, Show, createEffect, createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { clock } from '#shared/clock.ts';
import type { ApprovedPackLauncher } from '#shared/contracts/control/pack-messages.ts';
import { STATES } from '#shared/states.ts';
import { DEFAULT_REPLY_TIMEOUT_MS, requestFailureText } from '../action-status.ts';
import type { LiveSession } from '../add-session-core.ts';
import { agentAccountSummary, agentAccountsOf, onAgentAccountsChanged, refreshAgentAccounts } from '../agent-logins.ts';
import { needsAttention } from '../attention-core.ts';
import { cloneJobOf, cloneJobStatusText, isCloneJobUnsettled, onCloneJobsChanged, requestGithubRepos, requestRepositoryClones } from '../onboarding/clone-jobs.ts';
import { createRepoRootsAdder } from '../onboarding/repo-roots-adder.ts';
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
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { Listbox } from '../ui/Listbox.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { Tabs } from '../ui/Tabs.tsx';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { AddSessionPanel } from './AddSessionPanel.tsx';
import {
  ADD_SESSION_PANEL_ID,
  ADD_SESSION_TABS,
  accountSlotListboxOf,
  addSessionDisplayOf,
  agentSlotListboxOf,
  applyAccountsChanged,
  applyAgentsListed,
  applyAgentsLoadError,
  applyFolderPathInput,
  applyGithubReposReply,
  applyLiveSettingsPayload,
  applyModelFindInput,
  applyModelFindKeydown,
  applyOpenTab,
  applyPickAccount,
  applyPickAgent,
  applyPickEffort,
  applyPickModelOption,
  applyPickPlace,
  applyPickProjectOption,
  applyProjectFindInput,
  applyProjectFindKeydown,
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
  decidePathKeydown,
  effortSlotListboxOf,
  modelSlotComboboxOf,
  projectSlotComboboxOf,
  workspaceComboboxOf,
} from './add-session-picker-core.ts';
import type { AddSessionPickerState, AddSessionRequestPayload, AddSessionTabItem, AgentSlotOption, GithubRepo } from './add-session-picker-core.ts';

interface AddSessionPickerOptions {
  onStarted: () => void;
  onCancel?: () => void;
  onStudioStarted?: ((mainId: string) => void) | null;
  studioRepoDir?: string | null;
}

interface AddSessionPickerHandle {
  refresh: () => void;
  applyLiveSettings: () => void;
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

function dispatchActionRequest(request: AddSessionRequestPayload, isStudio: boolean) {
  return ACTION_DISPATCH_BY_TYPE[request.requestType](request, isStudio);
}

function isFirstClickOfGesture(event: MouseEvent): boolean {
  return event.detail <= 1;
}

function agentMarkRef(agentId: () => string, label: () => string) {
  let markElement: HTMLSpanElement | undefined;
  createEffect(
    () => [agentId(), label()] as const,
    ([id, text]) => {
      if (markElement) paintAgentChoiceMark(markElement, id, text);
    },
  );
  return (element: HTMLSpanElement) => {
    markElement = element;
    element.setAttribute('aria-hidden', 'true');
  };
}

function AddSessionPicker(props: AddSessionPickerProps): JSX.Element {
  const isStudio = props.onStudioStarted !== null && props.onStudioStarted !== undefined;
  const pickerState = createSyncedSignal(createInitialAddSessionState({ isStudio, studioRepoDir: props.studioRepoDir ?? null }));
  const externalVersion = createSyncedSignal(0);

  let pickEl: HTMLDivElement | undefined;
  let projectFindEl: HTMLInputElement | undefined;
  let confirmBtnEl: HTMLButtonElement | undefined;

  const bumpExternal = () => externalVersion.update((count) => count + 1);
  const focusFirstControl = () => {
    if (document.documentElement.dataset.layout === 'phone') {
      props.dialog.focus();
      return;
    }
    const firstControl = projectFindEl ?? props.dialog.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    firstControl?.focus();
  };

  const settleWork = (errorText?: string): void => {
    pickerState.update((current) => applyWorkIdle(current, errorText));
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
        pickerState.update((current) => applyAgentsListed(current, started.loadNumber, message, readLiveSessions(), agentAccountsOf));
      })
      .catch((reason: unknown) => {
        pickerState.update((current) => applyAgentsLoadError(current, started.loadNumber, requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS)));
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

  props.onHandle({ refresh, applyLiveSettings });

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

  const repoRootsAdder = createRepoRootsAdder({ onAdded: () => { void fillProjectList(); } });

  createEffect(
    () => pickerState.read().scanState,
    (scanState) => {
      if (scanState.kind === 'empty') repoRootsAdder.setSuggestions(scanState.suggestions);
    },
  );
  createEffect(
    () => display().isPickingLocked,
    (isLocked) => {
      if (!pickEl) return;
      const focused = document.activeElement;
      if (isLocked && (pickEl.contains(focused) || focused === confirmBtnEl)) props.dialog.focus();
      pickEl.inert = isLocked;
    },
  );

  onSettled(() => {
    focusFirstControl();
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

  const openTab = (tabValue: string) => pickerState.update((current) => applyOpenTab(current, tabValue));
  const pickFirstMatch = (event: KeyboardEvent, stateAfterKeydown: AddSessionPickerState) => {
    if (stateAfterKeydown === pickerState.peek()) return;
    event.preventDefault();
    pickerState.update(stateAfterKeydown);
  };

  return (
    <>
      <h2 class="dialog-title" id="add-session-title">What are we working on?</h2>
      <div ref={(element) => { pickEl = element; }} class="add-session-form" id="add-session-pick">
        <div class="add-session-agents">
          <Listbox<AgentSlotOption>
            class="add-session-list"
            label="Agents"
            options={agentListbox().options}
            optionKey={(option) => option.key}
            optionText={(option) => option.label}
            optionClass={() => 'add-session-row'}
            renderOption={(option) => (
              <>
                <span class="agent-mark" ref={agentMarkRef(() => option.id, () => option.label)} />
                <span class="add-session-row-name">{option.label}</span>
              </>
            )}
            pickedKeys={agentListbox().pickedKeys}
            onPick={(option) => pickerState.update((current) => applyPickAgent(current, option.id, agentAccountsOf(option.id)))}
            onEscape={props.onCancel}
          />
          <fieldset class="add-session-launchers" id="add-session-launchers" aria-label="Pack launchers" hidden={launchers().length === 0}>
            <For each={launchers()}>
              {(launcher) => (
                <div class="add-session-launcher">
                  <Button
                    variant="secondary"
                    label={launcher.label}
                    disabled={launcher.disabledReason !== null}
                    onClick={(event) => {
                      if (isFirstClickOfGesture(event)) executeSubmission(buildPackLaunchSubmission(pickerState.peek(), launcher.pack, launcher.id, DEFAULT_REPLY_TIMEOUT_MS, hasPendingLaunch()));
                    }}
                  />
                  <span class="dialog-hint">{launcher.disabledReason ?? `${launcher.agent} in ${launcher.project}`}</span>
                </div>
              )}
            </For>
          </fieldset>
        </div>
        <div class="add-session-choices">
          <Tabs<AddSessionTabItem>
            listId="add-session-tabs"
            listClass="add-session-tabs"
            listLabel="Session choices"
            items={ADD_SESSION_TABS}
            activeValue={pickerState.read().tab}
            onChange={openTab}
            onClickSelect={openTab}
            triggerClass="add-session-tab"
            renderTrigger={(tab) => (
              <>
                <span class="add-session-tab-label">{tab().label}</span>
                <span class="add-session-tab-value" data-unset={display().valueByTab[tab().value] === null ? 'true' : undefined}>{display().valueByTab[tab().value] ?? 'none'}</span>
              </>
            )}
          />
          <div class="add-session-panel" id={ADD_SESSION_PANEL_ID} role="tabpanel" aria-labelledby={`add-session-tab-${pickerState.read().tab}`}>
            <AddSessionPanel
              panel={display().panel}
              emptyText={display().emptyText}
              place={pickerState.read().place}
              projectQuery={pickerState.read().projectQuery}
              workspaceQuery={pickerState.read().workspaceQuery}
              modelQuery={pickerState.read().modelQuery}
              folderPath={pickerState.read().folderPath}
              isRepoRootsAdderShown={pickerState.read().isRepoRootsAdderShown}
              repoRootsAdder={repoRootsAdder.element}
              scanStatusTone={display().scanStatusTone}
              scanStatusText={display().scanStatusText}
              accounts={accountListbox()}
              models={modelCombobox()}
              efforts={effortListbox()}
              projects={projectCombobox()}
              workspace={workspaceCombobox()}
              onPickPlace={(place) => pickerState.update((current) => applyPickPlace(current, place))}
              onProjectFindInput={(query) => pickerState.update((current) => applyProjectFindInput(current, query))}
              onProjectFindKeyDown={(event, hasHighlightedOption) => {
                pickFirstMatch(event, applyProjectFindKeydown(pickerState.peek(), event.key, event.isComposing, hasHighlightedOption));
              }}
              onModelFindInput={(query) => pickerState.update((current) => applyModelFindInput(current, query))}
              onModelFindKeyDown={(event, hasHighlightedOption) => {
                pickFirstMatch(event, applyModelFindKeydown(pickerState.peek(), event.key, event.isComposing, hasHighlightedOption));
              }}
              onWorkspaceFindInput={(query) => pickerState.update((current) => applyWorkspaceFindInput(current, query))}
              onFolderPathInput={(folderPath) => pickerState.update((current) => applyFolderPathInput(current, folderPath))}
              onFolderPathKeyDown={(event) => {
                if (decidePathKeydown(event.key, event.isComposing) === 'submit') submitCurrent();
              }}
              onPickAccount={(option) => pickerState.update((current) => applyPickAccount(current, option.value, agentAccountsOf(current.selectedAgentId)))}
              onPickModel={(option) => pickerState.update((current) => applyPickModelOption(current, option))}
              onPickEffort={(option) => pickerState.update((current) => applyPickEffort(current, option.effort))}
              onPickProject={(option) => pickerState.update((current) => applyPickProjectOption(current, option))}
              onToggleRepo={(option) => pickerState.update((current) => applyToggleWorkspaceRepo(current, option.path))}
              onScanAgain={() => { void fillProjectList(); }}
              onEscape={props.onCancel}
              projectFindRef={(element) => { projectFindEl = element; }}
            />
          </div>
        </div>
      </div>
      <div class="add-session-message">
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
        <p class="dialog-hint" id="add-session-sign-in" role="status" hidden={display().signInHintText === null}>
          {display().signInHintText}
        </p>
        <p class="dialog-hint" id="add-session-unprotected" hidden={display().unprotectedHintText === null}>
          {display().unprotectedHintText}
        </p>
        <div class="dialog-error" id="add-session-error">
          {pickerState.read().errorText}
        </div>
      </div>
      <div class="dialog-actions add-session-actions" id="add-session-actions">
        <ActionStatusLine class="dialog-hint add-session-status" tone={display().startStatusTone} text={display().startStatusText} />
        <Show when={props.onCancel}>
          {(onCancel) => <Button variant="secondary" label="Cancel" onClick={() => onCancel()()} />}
        </Show>
        <Button
          ref={(element) => { confirmBtnEl = element; }}
          variant="primary"
          label="Start session"
          disabled={display().confirmDisabled}
          onClick={(event) => { if (isFirstClickOfGesture(event)) submitCurrent(); }}
        />
      </div>
    </>
  );
}

export function mountAddSessionPicker(dialog: HTMLElement, options: AddSessionPickerOptions): AddSessionPickerHandle {
  const handleBox: { current: AddSessionPickerHandle } = { current: { refresh: () => {}, applyLiveSettings: () => {} } };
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
  };
}
