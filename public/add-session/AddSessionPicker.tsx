import { For, Show, createEffect, createMemo, flush, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { clock } from '#shared/clock.ts';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { ApprovedPackLauncher } from '#shared/contracts/control/pack-messages.ts';
import { DEFAULT_REPLY_TIMEOUT_MS, requestFailureText } from '../action-status.ts';
import { agentAccountSummary } from '../agent-logins.ts';
import { markAsNotCredential } from '../dom-helpers.ts';
import { cloneJobOf, cloneJobStatusText, isCloneJobUnsettled, onCloneJobsChanged, requestRepositoryClones } from '../onboarding/clone-jobs.ts';
import { createRepoRootsAdder } from '../onboarding/RepoRootsAdder.tsx';
import { addSessionRefusalText, revealAddedSession } from '../session-actions.ts';
import { watchPacksCollection } from '../state/collections/packs.ts';
import { hasPendingLaunch, watchPendingLaunches } from '../state/collections/sessions.ts';
import { settingsPayloadSnapshot } from '../state/collections/settings.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { Combobox } from '../ui/Combobox.tsx';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { AddSessionNotes } from './AddSessionNotes.tsx';
import { AddSessionSentence } from './AddSessionSentence.tsx';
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
  applyMachineChanged,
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
  modelSlotViewOf,
  projectSlotComboboxOf,
  refocusTransition,
  workspaceComboboxOf,
} from './add-session-picker-core.ts';
import type { AddSessionRequestPayload, AddSessionSlot, AddSessionTransition, GithubRepo, WorkspaceRepoOption } from './add-session-picker-core.ts';
import { MachineSlotPanel } from './MachineSlotPanel.tsx';
import { displayBesideMachine, machineFocusTargetOf } from './machine-slot-core.ts';
import type { MachineSlot } from './machine-slot.ts';
import { createPickerMachineController } from './picker-machine-controller.ts';
import type { PickerSource } from './picker-source.ts';

interface AddSessionPickerOptions {
  onStarted: () => void;
  onCancel?: () => void;
  machineSlot: MachineSlot;
}

interface AddSessionPickerHandle {
  refresh: () => void;
  applyLiveSettings: () => void;
  applyAgentsBroadcast: (message: ServerMessage) => void;
  focus: () => void;
}

interface AddSessionPickerProps extends AddSessionPickerOptions {
  dialog: HTMLElement;
  onPickMachine: (machineId: string | null) => void;
  onHandle: (handle: AddSessionPickerHandle) => void;
}

const HANDLE_OF_NO_PICKER: AddSessionPickerHandle = { refresh: () => {}, applyLiveSettings: () => {}, applyAgentsBroadcast: () => {}, focus: () => {} };

function isClickOfEarlierPress(event: MouseEvent): boolean {
  return event.detail > 1;
}

type PickerFocusTarget = ReturnType<typeof decideFocusTarget> | NonNullable<ReturnType<typeof machineFocusTargetOf>>;

function focusElementByTarget(
  target: PickerFocusTarget,
  refs: {
    dialog: HTMLElement;
    machineWord?: HTMLButtonElement;
    findInput?: HTMLInputElement;
    listEl?: HTMLElement;
    workspaceFindInput?: HTMLInputElement;
    pathInput?: HTMLInputElement;
    confirmBtn?: HTMLButtonElement;
  },
): void {
  const focusByTarget: Record<PickerFocusTarget, () => void> = {
    none: () => {},
    dialog: () => refs.dialog.focus(),
    'machine-word': () => refs.machineWord?.focus(),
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
  const pickerState = createSyncedSignal(createInitialAddSessionState());
  const externalVersion = createSyncedSignal(0);

  let pickEl: HTMLDivElement | undefined;
  let findInputEl: HTMLInputElement | undefined;
  let listEl: HTMLElement | undefined;
  let machineListEl: HTMLElement | undefined;
  let workspacePanelEl: HTMLDivElement | undefined;
  let workspaceFindInputEl: HTMLInputElement | undefined;
  let folderPanelEl: HTMLDivElement | undefined;
  let pathInputEl: HTMLInputElement | undefined;
  let launchersEl: HTMLFieldSetElement | undefined;
  let confirmBtnEl: HTMLButtonElement | undefined;
  let repoRootsHostEl: HTMLDivElement | undefined;
  const wordElements = new Set<HTMLButtonElement>();
  let isPickerOpen = true;

  const bumpExternal = () => externalVersion.update((count) => count + 1);
  const focusCurrent = () => {
    const isPhone = document.documentElement.dataset.layout === 'phone';
    const machine = props.machineSlot.peek();
    focusElementByTarget(
      machineFocusTargetOf(machine, isPhone) ?? decideFocusTarget(pickerState.peek(), isPhone),
      { dialog: props.dialog, machineWord: [...wordElements].find((word) => word.dataset.slot === 'machine' && word.isConnected), findInput: findInputEl, listEl: machine.panel ? machineListEl : listEl, workspaceFindInput: workspaceFindInputEl, pathInput: pathInputEl, confirmBtn: confirmBtnEl },
    );
  };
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
    void machineController.source().start(request)
      .then((outcome) => {
        const startDecision = decideActionOutcome(outcome, addSessionRefusalText);
        if (startDecision.kind === 'refused') {
          pickerState.update((current) => applyWorkIdle(current, startDecision.errorText));
          return;
        }
        props.onStarted();
        revealAddedSession(startDecision.sessionId);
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
    props.machineSlot.closeList();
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
    const active = machineController.source();
    executeSubmission(buildStartSubmission(state, { accounts: active.accountsOf(state.selectedAgentId), readCloneJob: cloneJobOf, suggestName: active.suggestName, defaultTimeoutMs: DEFAULT_REPLY_TIMEOUT_MS, hasPendingLaunch: hasPendingLaunch() }));
  };

  const fillProjectList = () => {
    const started = beginRepoScan(pickerState.peek());
    const active = machineController.source();
    pickerState.update(started.state);
    return active.scanProjects()
      .then((message) => pickerState.update((current) => applyRepoScanReply(current, started.scanNumber, message, active.liveSessions())))
      .catch((reason: unknown) => pickerState.update((current) => applyRepoScanError(current, started.scanNumber, requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS))));
  };

  const loadAgents = () => {
    const started = beginAgentsLoad(pickerState.peek());
    const active = machineController.source();
    pickerState.update(started.state);
    const applyListed = (message: ServerMessage) => applyTransition(applyAgentsListed(pickerState.peek(), started.loadNumber, message, active.liveSessions(), active.accountsOf, isFocusAdrift()), true);
    const isWanted = () => isPickerOpen && pickerState.peek().agentsLoadCount === started.loadNumber;
    return active.listAgents()
      .then((message) => { applyListed(message); return active.followAgentScan(message, { isWanted, onListed: applyListed }); })
      .catch((reason: unknown) => applyTransition(applyAgentsLoadError(pickerState.peek(), started.loadNumber, requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS), isFocusAdrift()), true));
  };

  const loadSettings = () => {
    const started = beginSettingsLoad(pickerState.peek());
    pickerState.update(started.state);
    return machineController.source().loadSettings()
      .then((message) => pickerState.update((current) => applySettingsMessage(current, started.loadNumber, message)))
      .catch((reason: unknown) => pickerState.update((current) => applySettingsLoadError(current, started.loadNumber, requestFailureText(reason, DEFAULT_REPLY_TIMEOUT_MS))));
  };

  const refresh = () => {
    const active = machineController.source();
    void active.listStartPicks().then((message) => { if (active === machineController.source()) pickerState.update((current) => applyStartPicksReply(current, message, active.liveSessions())); }).catch(() => {});
    void fillProjectList();
    void active.listGithubRepos().then((repos) => { if (active === machineController.source() && repos !== null) pickerState.update((current) => applyGithubReposReply(current, repos)); });
    void loadAgents();
    void loadSettings();
  };

  const applyLiveSettings = () => pickerState.update((current) => applyLiveSettingsPayload(current, settingsPayloadSnapshot()));
  const applyAgentsBroadcastMessage = (message: ServerMessage) => {
    const active = machineController.source();
    applyTransition(applyAgentsBroadcast(pickerState.peek(), message, active.liveSessions(), active.accountsOf, isFocusAdrift()), true);
  };
  const registerHandleFor = (active: PickerSource) => props.onHandle(active.isHome ? { refresh, applyLiveSettings, applyAgentsBroadcast: applyAgentsBroadcastMessage, focus: focusCurrent } : { ...HANDLE_OF_NO_PICKER, focus: focusCurrent });
  const loadEveryList = () => { machineController.source().refreshAccounts(); refresh(); };
  const machineController = createPickerMachineController({
    machineSlot: props.machineSlot,
    onMachineChanged: (isHomeMachine) => { pickerState.update((current) => applyMachineChanged(current, isHomeMachine)); bumpExternal(); },
    onReady: loadEveryList,
    onAccountsChanged: (active) => { pickerState.update((current) => applyAccountsChanged(current, active.accountsOf(current.selectedAgentId))); bumpExternal(); },
    onHandleSourceChanged: registerHandleFor,
  });
  registerHandleFor(machineController.source());

  const display = createMemo(() => {
    externalVersion.read();
    const state = pickerState.read();
    return displayBesideMachine(addSessionDisplayOf(state, machineController.source().accountsOf(state.selectedAgentId), agentAccountSummary, hasPendingLaunch()), props.machineSlot.read());
  });
  const isMachineReady = createMemo(() => props.machineSlot.read().isReady);
  const agentListbox = createMemo(() => agentSlotListboxOf(pickerState.read()));
  const accountListbox = createMemo(() => {
    externalVersion.read();
    const state = pickerState.read();
    return accountSlotListboxOf(state, machineController.source().accountsOf(state.selectedAgentId));
  });
  const modelList = createMemo(() => modelSlotViewOf(pickerState.read()));
  const effortListbox = createMemo(() => effortSlotListboxOf(pickerState.read()));
  const projectCombobox = createMemo(() => {
    externalVersion.read();
    return projectSlotComboboxOf(pickerState.read(), cloneJobOf, cloneJobStatusText, clock.nowMs());
  });
  const workspaceCombobox = createMemo(() => workspaceComboboxOf(pickerState.read()));
  const launchers = createMemo<readonly ApprovedPackLauncher[]>(() => { externalVersion.read(); return machineController.source().launchers(); });
  const repoRootsAdder = createRepoRootsAdder({ onAdded: () => { void fillProjectList(); }, lifecycleHost: props.dialog });

  createEffect(() => pickerState.read().scanState, (scanState) => { if (machineController.isHome() && scanState.kind === 'empty') repoRootsAdder.setSuggestions(scanState.suggestions); });
  createEffect(
    () => display().isPickingLocked,
    (isLocked) => {
      const regions = [pickEl, workspacePanelEl, folderPanelEl, launchersEl].filter((el): el is NonNullable<typeof el> => el !== undefined);
      if (isLocked && regions.some((region) => region.contains(document.activeElement))) props.dialog.focus();
      for (const region of regions) region.inert = isLocked;
    },
  );

  onSettled(() => {
    const stopMachine = machineController.start();
    if (repoRootsHostEl) repoRootsHostEl.append(repoRootsAdder.element);
    const stopClones = onCloneJobsChanged(bumpExternal);
    const stopPacks = watchPacksCollection(bumpExternal);
    const stopLaunches = watchPendingLaunches(bumpExternal);
    return () => { isPickerOpen = false; stopMachine(); stopClones(); stopPacks(); stopLaunches(); };
  });

  const openSlotFromWord = (slot: AddSessionSlot) => {
    props.machineSlot.closeList();
    applyTransition(applyReopenSlot(pickerState.peek(), slot), true);
  };
  const openMachines = () => {
    props.machineSlot.press();
    focusCurrent();
  };
  const registerWord = (element: HTMLButtonElement) => { wordElements.add(element); };

  return (
    <>
      <h2 class="dialog-title" id="add-session-title">What are we working on?</h2>
      <AddSessionSentence display={display()} machine={props.machineSlot.read()} onOpenMachines={openMachines} onOpenSlot={openSlotFromWord} wordRef={registerWord} />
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
      <MachineSlotPanel panel={props.machineSlot.read().panel} onPick={props.onPickMachine} onEscape={props.onCancel} listRef={(element) => { machineListEl = element; }} />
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
          models={modelList()}
          efforts={effortListbox()}
          projects={projectCombobox()}
          onFindInput={(query) => pickerState.update((current) => applyFindInput(current, query))}
          onFindKeyDown={(event, hasHighlightedOption) => {
            const transition = applyFindKeydown(pickerState.peek(), event.key, event.isComposing, hasHighlightedOption);
            if (transition === null) return;
            event.preventDefault();
            applyTransition(transition, true);
          }}
          onPickAgent={(option) => applyTransition(applyPickAgent(pickerState.peek(), option.id, machineController.source().accountsOf(option.id)), true)}
          onPickAccount={(option) => applyTransition(applyPickAccount(pickerState.peek(), option.value, machineController.source().accountsOf(pickerState.peek().selectedAgentId)), true)}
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
        <p class="dialog-hint" id="add-session-no-projects" hidden={machineController.isHome() || display().repoRootsHidden}>No projects found on this machine. Choose Any folder and give its full path there.</p>
        <div
          ref={(element) => { repoRootsHostEl = element; }}
          class="dialog-repo-roots"
          id="add-session-repo-roots"
          hidden={!machineController.isHome() || display().repoRootsHidden}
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
      <AddSessionNotes state={pickerState.read()} display={display()} isMachineReady={isMachineReady()} />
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

function AddSessionPickerPerMachine(props: AddSessionPickerOptions & { dialog: HTMLElement; onHandle: (handle: AddSessionPickerHandle) => void; onPickMachine: (machineId: string | null) => void }): JSX.Element {
  onSettled(() => props.machineSlot.follow());
  return (
    <AddSessionPicker
      dialog={props.dialog}
      onStarted={props.onStarted}
      onCancel={props.onCancel}
      machineSlot={props.machineSlot}
      onPickMachine={props.onPickMachine}
      onHandle={props.onHandle}
    />
  );
}

export function mountAddSessionPicker(dialog: HTMLElement, options: AddSessionPickerOptions): Omit<AddSessionPickerHandle, 'focus'> {
  const handleBox = { current: HANDLE_OF_NO_PICKER };
  const pickMachine = (machineId: string | null) => {
    options.machineSlot.pick(machineId);
    if (dialog.isConnected) handleBox.current.focus();
  };
  mountIsland(dialog, () => (
    <AddSessionPickerPerMachine {...options} dialog={dialog} onPickMachine={pickMachine} onHandle={(nextHandle) => { handleBox.current = nextHandle; }} />
  ));
  return {
    refresh: () => handleBox.current.refresh(),
    applyLiveSettings: () => handleBox.current.applyLiveSettings(),
    applyAgentsBroadcast: (message) => handleBox.current.applyAgentsBroadcast(message),
  };
}
