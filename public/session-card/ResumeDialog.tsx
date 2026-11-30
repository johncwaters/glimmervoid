import { For, Show, createEffect, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { clock } from '#shared/clock.ts';
import { DEFAULT_REPLY_TIMEOUT_MS, paintActionStatus, requestFailureText } from '../action-status.ts';
import resumeConversationAction, { resumeConversationFailureText } from '../state/actions/resume-conversation.ts';
import startSessionAction from '../state/actions/start-session.ts';
import { requestConversations } from '../state/collections/sessions.ts';
import { createLineIcon, PLUS_ICON_PATH } from '../svg-dom.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { runRestartMessage, runSessionAction } from './card-actions.ts';
import { sessionUIs } from './card-registry.ts';
import { openConfirmDialog } from './modal.ts';
import { runRestartChoice } from './restart-menu-core.ts';
import {
  RESTART_CHOICE_BY_TARGET_KIND,
  conversationIdOfTarget,
  conversationsListFailed,
  earlierRowAgeText,
  earlierRowOptionIndex,
  initialResumeDialogState,
  isDormantRestart,
  isResumeOptionSelected,
  listedConversations,
  resumeApplyEnded,
  resumeApplyStarted,
  resumeDialogDisplayOf,
  resumeKeyStep,
  selectedRestartTarget,
  selectedResumeOption,
} from './resume-dialog-core.ts';
import type { RestartTarget } from './resume-dialog-core.ts';

const BRANCH_ICON_PATH = 'M4.5 5v6 M11.5 7c0 3-7 2-7 4 M6 3.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 1 1 3 0z M6 12.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 1 1 3 0z M13 5.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 1 1 3 0z';
const CONTINUE_ICON_PATH = 'M13 8a5 5 0 1 1-1.5-3.6 M13 2.5v3h-3';

interface ResumeDialogProps {
  sessionId: string;
  readState: () => string;
  canListEarlier: boolean;
  onClose: () => void;
}

function ResumeDialog(props: ResumeDialogProps): JSX.Element {
  const dialogState = createSyncedSignal(initialResumeDialogState(props.canListEarlier));
  const display = () => resumeDialogDisplayOf(dialogState.read());
  const isSelected = (optionIndex: number) => isResumeOptionSelected(dialogState.read(), optionIndex);
  const optionElements: HTMLButtonElement[] = [];
  let statusElement: HTMLParagraphElement | undefined;
  let isMounted = true;

  createEffect(
    () => display().applyErrorText,
    (errorText) => { if (statusElement) paintActionStatus(statusElement, 'error', errorText); },
  );

  onSettled(() => {
    requestAnimationFrame(() => optionElements[0]?.focus());
    if (props.canListEarlier) {
      requestConversations(props.sessionId, DEFAULT_REPLY_TIMEOUT_MS)
        .then((reply) => { if (isMounted) dialogState.update((state) => listedConversations(state, reply)); })
        .catch((error: unknown) => { if (isMounted) dialogState.update((state) => conversationsListFailed(state, requestFailureText(error, DEFAULT_REPLY_TIMEOUT_MS))); });
    }
    return () => { isMounted = false; };
  });

  const bindConversation = async (target: RestartTarget): Promise<boolean> => {
    if (target.kind === 'this') return true;
    const result = await resumeConversationAction({ id: props.sessionId, conversationId: conversationIdOfTarget(target) });
    if (result.ok) return true;
    if (isMounted) dialogState.update((state) => resumeApplyEnded(state, resumeConversationFailureText(result.error.message, result.refusedReply)));
    return false;
  };

  const startDormantSessionInto = async (target: RestartTarget): Promise<void> => {
    dialogState.update(resumeApplyStarted);
    const isBound = await bindConversation(target);
    if (!isBound) return;
    props.onClose();
    void runSessionAction(props.sessionId, startSessionAction({ id: props.sessionId }));
  };

  const restartIntoSelected = (): void => {
    const state = dialogState.peek();
    if (state.isApplying) return;
    if (!sessionUIs.get(props.sessionId)) {
      props.onClose();
      return;
    }
    const target = selectedRestartTarget(state);
    if (isDormantRestart(props.readState())) {
      void startDormantSessionInto(target);
      return;
    }
    props.onClose();
    runRestartChoice(RESTART_CHOICE_BY_TARGET_KIND[target.kind], props.sessionId, {
      readState: props.readState,
      send: (message) => { void runRestartMessage(props.sessionId, message); },
      confirm: openConfirmDialog,
    }, conversationIdOfTarget(target));
  };

  const selectOption = (optionIndex: number): void => {
    dialogState.update((state) => selectedResumeOption(state, optionIndex));
  };

  const handlePickerKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      restartIntoSelected();
      return;
    }
    const step = resumeKeyStep(event.key);
    if (step === null) return;
    event.preventDefault();
    const nextState = selectedResumeOption(dialogState.peek(), dialogState.peek().selectedIndex + step);
    dialogState.update(() => nextState);
    const nextOption = optionElements[nextState.selectedIndex];
    nextOption?.focus();
    nextOption?.scrollIntoView({ block: 'nearest' });
  };

  const option = (optionIndex: number, className: string, children: JSX.Element): JSX.Element => (
    <Pressable
      ref={(element: HTMLButtonElement) => { optionElements[optionIndex] = element; }}
      class={className}
      role="option"
      aria-selected={isSelected(optionIndex) ? 'true' : 'false'}
      tabindex={isSelected(optionIndex) ? 0 : -1}
      onClick={() => selectOption(optionIndex)}
    >
      {children}
    </Pressable>
  );

  return (
    <Dialog
      title="Restart"
      dialogClass="dialog resume-dialog"
      confirmLabel="Restart"
      closeOnConfirm={false}
      defaultAction="autofocus"
      onConfirm={restartIntoSelected}
      onClose={() => props.onClose()}
      actionsStart={<span class="resume-key-hint"><kbd>Up</kbd> <kbd>Down</kbd> choose, <kbd>Enter</kbd> restart</span>}
    >
      <div class="resume-picker" role="listbox" aria-label="Conversation to restart into" onKeyDown={handlePickerKeydown}>
        <div class="resume-tiles">
          {option(0, 'resume-tile', <>{createLineIcon(CONTINUE_ICON_PATH, '1.5')}<span class="resume-tile-title">Continue</span><span class="resume-tile-description">Keeps this conversation going</span></>)}
          {option(1, 'resume-tile', <>{createLineIcon(PLUS_ICON_PATH, '1.5')}<span class="resume-tile-title">Fresh start</span><span class="resume-tile-description">New conversation. <span class="resume-tile-cost">This one ends.</span></span></>)}
        </div>
        <Show when={display().isEarlierShown}>
          <div class="resume-section">Earlier in this repo<span class="resume-section-count">{display().earlierCountText}</span></div>
          <fieldset class="resume-list" aria-label="Earlier in this repo">
            <Show when={display().earlierMessage}>
              {(message) => <div class="resume-empty">{message()}</div>}
            </Show>
            <For each={display().earlierRows}>
              {(row, rowIndex) => option(earlierRowOptionIndex(rowIndex()), 'resume-item', <>
                <span class="resume-item-title">{row.title}</span>
                <span class="resume-item-age">{earlierRowAgeText(row, clock.nowMs())}</span>
                <span class="resume-item-meta">
                  {createLineIcon(BRANCH_ICON_PATH, '1.5')}
                  <Show when={row.branchLabel}>{(branch) => <span>{branch()}</span>}</Show>
                  <span class="resume-item-worktree">{row.worktreeLabel}</span>
                </span>
              </>)}
            </For>
          </fieldset>
        </Show>
      </div>
      <p
        ref={(element) => { statusElement = element; }}
        class={display().applyErrorText ? 'dialog-error text-meta text-state-failed' : 'dialog-error'}
        role="status"
        hidden={!display().applyErrorText}
      />
    </Dialog>
  );
}

export function openRestartDialog(sessionId: string, { readState, canListEarlier }: { readState: () => string; canListEarlier: boolean }): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let disposeIsland = (): void => {};
  const close = (): void => {
    disposeIsland();
    host.remove();
  };
  disposeIsland = mountIsland(host, () => ResumeDialog({ sessionId, readState, canListEarlier, onClose: close }));
}
