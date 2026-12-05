import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';
import { hasShownSessions, setHasShownSessions } from '../ui-prefs.ts';

type FirstRunChecklistModule = typeof import('./first-run-checklist.ts');
type QuietVoidModule = typeof import('./QuietVoidBackdrop.tsx');

interface ChecklistPlacement {
  host: HTMLElement;
  isShown: boolean;
}

let loadedChecklist: FirstRunChecklistModule | null = null;
let pendingChecklistLoad: Promise<FirstRunChecklistModule | null> | null = null;
let pendingBackdropLoad: Promise<QuietVoidModule | null> | null = null;
let backdrop: HTMLElement | null = null;
let isBoardRevealed = false;
let latestPlacement: ChecklistPlacement | null = null;

function loadChecklist(): Promise<FirstRunChecklistModule | null> {
  pendingChecklistLoad ??= import('./first-run-checklist.ts').then(
    (checklist) => {
      loadedChecklist = checklist;
      return checklist;
    },
    (error: unknown) => {
      pendingChecklistLoad = null;
      reportToServerLog('first-run', `first-run checklist failed to load: ${describeFailure(error)}`);
      return null;
    },
  );
  return pendingChecklistLoad;
}

function loadBackdrop(): Promise<QuietVoidModule | null> {
  pendingBackdropLoad ??= import('./QuietVoidBackdrop.tsx').catch((error: unknown) => {
    pendingBackdropLoad = null;
    reportToServerLog('first-run', `quiet void backdrop failed to load: ${describeFailure(error)}`);
    return null;
  });
  return pendingBackdropLoad;
}

function rememberSessionsShown() {
  if (!hasShownSessions()) setHasShownSessions(true);
}

function hideBackdrop() {
  if (backdrop && !backdrop.hidden) backdrop.hidden = true;
}

function placeBackdrop(host: HTMLElement, quietVoid: QuietVoidModule) {
  if (backdrop?.isConnected && backdrop.parentElement === host) {
    backdrop.hidden = false;
    return;
  }
  backdrop?.remove();
  backdrop = quietVoid.createQuietVoidBackdrop();
  host.append(backdrop);
}

function showBackdrop() {
  void loadBackdrop().then((quietVoid) => {
    if (!quietVoid || !latestPlacement?.isShown || !hasShownSessions()) return;
    placeBackdrop(latestPlacement.host, quietVoid);
  });
}

function showChecklist(host: HTMLElement, isShown: boolean) {
  if (loadedChecklist) {
    loadedChecklist.showFirstRunChecklist(host, isShown);
    return;
  }
  if (!isShown || !isBoardRevealed) return;
  void loadChecklist().then((checklist) => {
    if (checklist && latestPlacement) checklist.showFirstRunChecklist(latestPlacement.host, latestPlacement.isShown && !hasShownSessions());
  });
}

export function showFirstRunChecklist(host: HTMLElement, isShown: boolean) {
  latestPlacement = { host, isShown };
  if (!isShown) {
    rememberSessionsShown();
    hideBackdrop();
    showChecklist(host, false);
    return;
  }
  if (!hasShownSessions()) {
    hideBackdrop();
    showChecklist(host, true);
    return;
  }
  showChecklist(host, false);
  if (isBoardRevealed) showBackdrop();
}

export function refreshFirstRunChecklist() {
  loadedChecklist?.refreshFirstRunChecklist();
}

export function revealFirstRunChecklist() {
  isBoardRevealed = true;
  if (latestPlacement) showFirstRunChecklist(latestPlacement.host, latestPlacement.isShown);
}
