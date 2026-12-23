import type { FrameView } from '#shared/contracts/machine-frame.ts';
import { lastPathSegment } from '../add-session-core.ts';
import { clearHeaderError } from '../action-status.ts';
import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';
import { ADD_SESSION_ERROR_SOURCE, quickAddSession } from '../session-actions.ts';
import { sessionUIs } from '../session-card/card-registry.ts';
import { postToHome } from './embed-frame.ts';
import { showStartingNote } from './StartingNote.tsx';

type AddSessionView = Extract<FrameView, { kind: 'add-session' }>;

let shownView: AddSessionView | null = null;
let unresolvedStart: AddSessionView | null = null;
let hasSessionList = false;
let openPicker: { close: () => void } | null = null;

function handCancelToHome(): void {
  openPicker = null;
  postToHome({ type: 'gv-frame-shortcut', code: 'Escape', altKey: false, metaKey: false, shiftKey: false });
}

function namedMachineOf({ machineName }: AddSessionView) {
  return machineName === undefined ? undefined : { name: machineName, onPress: () => postToHome({ type: 'gv-frame-choose-machine' }) };
}

function showPicker(openingErrorText?: string): void {
  showStartingNote(null);
  const wantedView = shownView;
  if (!wantedView) return;
  import('../dialogs.ts').then(
    (dialogs) => {
      if (shownView !== wantedView || openPicker) return;
      openPicker = dialogs.createAddSessionDialog({ onCancel: handCancelToHome, fillsFrame: wantedView.startBesideSessionId === undefined, namedMachine: namedMachineOf(wantedView), openingErrorText });
    },
    (error: unknown) => reportToServerLog('embed', `the Add Session picker failed to load: ${describeFailure(error)}`),
  );
}

function showFailedStart(startedFromView: AddSessionView, reasonText: string): void {
  if (shownView !== startedFromView) return;
  clearHeaderError(ADD_SESSION_ERROR_SOURCE);
  showPicker(reasonText);
}

function startBeside(startedFromView: AddSessionView, sessionId: string): void {
  const projectPath = sessionUIs.get(sessionId)?.path;
  if (!projectPath) {
    if (shownView === startedFromView) showPicker();
    return;
  }
  const projectName = lastPathSegment(projectPath);
  if (shownView === startedFromView) showStartingNote(projectName);
  quickAddSession(projectPath, projectName, { onRefused: (reasonText) => showFailedStart(startedFromView, reasonText) });
}

function settleStart(): void {
  const start = unresolvedStart;
  if (!start?.startBesideSessionId || !hasSessionList) return;
  unresolvedStart = null;
  startBeside(start, start.startBesideSessionId);
}

export function settleAddSessionAfterSnapshot(): void {
  hasSessionList = true;
  settleStart();
}

export function closeAddSessionView(): void {
  shownView = null;
  showStartingNote(null);
  openPicker?.close();
  openPicker = null;
}

export function showAddSessionView(view: AddSessionView): void {
  shownView = view;
  if (view.startBesideSessionId !== undefined) {
    unresolvedStart = view;
    settleStart();
    return;
  }
  showPicker();
}
