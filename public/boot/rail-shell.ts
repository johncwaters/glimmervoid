import { flush } from 'solid-js';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { DEFAULT_REPLY_TIMEOUT_MS, reportHeaderError, requestFailureText } from '../action-status.ts';
import { sessionNameBase } from '../add-session-core.ts';
import { describeFailure } from '../client-error-core.ts';
import { holdMachine } from '../machines/machine-sessions.ts';
import { wakeMachine } from '../machines/machine-wake.ts';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';
import { ADD_SESSION_ERROR_SOURCE, revealAddedSession } from '../session-actions.ts';
import { SHELL_AGENT_ID } from '../session-card/agent-core.ts';
import { onSessionCardsChanged, sessionUIs } from '../session-card/card-registry.ts';
import { suggestSessionName } from '../session-card/naming.ts';
import addSessionAction, { scanRepoRoots } from '../state/actions/add-session.ts';
import { homeRepositories, linkedMachines, onMachinesApplied } from '../state/collections/machines.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { uiState } from '../ui-state-core.ts';
import {
  findMatchingScannedProjectPath,
  focusedRepositoryKeyOf,
  isSameRailShellControlView,
  railShellControlViewOf,
  refreshMachineFolderPlan,
} from './core/rail-shell-core.ts';
import type {
  FocusedShellSource,
  RailShellControlView,
  RailShellDeviceOption,
  RailShellFolderPlan,
} from './core/rail-shell-core.ts';

function readFocusedShellSource(): FocusedShellSource | null {
  const sessionId = uiState.snapshot().focusedSessionId;
  if (sessionId === null) return null;
  const ui = sessionUIs.get(sessionId);
  if (!ui) return null;
  const focused = { sessionId, server: ui.server, path: ui.path };
  return {
    ...focused,
    repositoryKey: focusedRepositoryKeyOf(focused, homeRepositories(), linkedMachines()),
  };
}

function readControlView(): RailShellControlView {
  return railShellControlViewOf(readFocusedShellSource(), homeRepositories(), linkedMachines());
}

const railShellControlView = createSyncedSignal<RailShellControlView>(readControlView());
const railShellMenuOpen = createSyncedSignal(false);
const openingServers = new Set<ServerKey>();

function refreshRailShellControlView(): void {
  const nextView = readControlView();
  railShellControlView.update((previous) => (isSameRailShellControlView(previous, nextView) ? previous : nextView));
  if (!nextView.hasMachines && railShellMenuOpen.peek()) railShellMenuOpen.update(false);
}

function setRailShellMenuOpen(isOpen: boolean): void {
  if (isOpen) refreshRailShellControlView();
  railShellMenuOpen.update(isOpen);
  flush();
}

uiState.subscribe((_state, changedKeys) => {
  if (changedKeys.includes('focusedSessionId')) refreshRailShellControlView();
});
onMachinesApplied(refreshRailShellControlView);
onSessionCardsChanged(refreshRailShellControlView);

function loadedSessionPathOf(machineId: string, sessionId: string): string | null {
  const ui = sessionUIs.get(sessionId);
  if (!ui || ui.server !== machineId) return null;
  const trimmed = ui.path.trim();
  return trimmed || null;
}

function loadedMatchingMachinePath(
  machineId: string,
  plan: Extract<RailShellFolderPlan, { kind: 'machine-session' | 'scan-repo' }>,
): string | null {
  if (plan.kind === 'machine-session') {
    const knownPath = loadedSessionPathOf(machineId, plan.sessionId);
    if (knownPath !== null) return knownPath;
  }
  const machineEntry = linkedMachines().find(({ machine }) => machine.id === machineId);
  const matchingSession = machineEntry?.sessions.find((session) => session.repositoryKey === plan.repositoryKey);
  return matchingSession ? loadedSessionPathOf(machineId, matchingSession.id) : null;
}

function trimTrailingPeriod(text: string): string {
  return text.trim().replace(/\.+$/, '');
}

function scanReplyError(reply: ServerMessage): string {
  if (reply.type === 'error' && reply.message.trim()) return reply.message.trim();
  if (reply.type === 'repo-roots-scanned' && reply.error?.trim()) return reply.error.trim();
  return `unexpected reply (${reply.type})`;
}

type ResolvedFolder = { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string };

async function resolveFolderPlan(server: ServerKey, plan: RailShellFolderPlan): Promise<ResolvedFolder> {
  if (plan.kind === 'exact') return { ok: true, path: plan.path };
  if (plan.kind === 'home') return { ok: true, path: '' };
  if (server !== HOME_SERVER) {
    const loadedPath = loadedMatchingMachinePath(server, plan);
    if (loadedPath !== null) return { ok: true, path: loadedPath };
  }
  try {
    const reply = await scanRepoRoots(server);
    if (server !== HOME_SERVER) {
      const pathAfterConnect = loadedMatchingMachinePath(server, plan);
      if (pathAfterConnect !== null) return { ok: true, path: pathAfterConnect };
    }
    if (reply.type !== 'repo-roots-scanned' || reply.error) {
      return { ok: false, error: scanReplyError(reply) };
    }
    return { ok: true, path: findMatchingScannedProjectPath(reply.directories, plan.repositoryKey) };
  } catch (error) {
    if (server !== HOME_SERVER) {
      const pathAfterConnect = loadedMatchingMachinePath(server, plan);
      if (pathAfterConnect !== null) return { ok: true, path: pathAfterConnect };
    }
    return { ok: false, error: requestFailureText(error, DEFAULT_REPLY_TIMEOUT_MS) };
  }
}

async function ensureMachineAwake(option: RailShellDeviceOption): Promise<boolean> {
  if (!option.needsWake || option.server === HOME_SERVER) return true;
  const problem = await wakeMachine(option.server);
  if (problem === null) return true;
  reportHeaderError({
    source: ADD_SESSION_ERROR_SOURCE,
    message: `${option.label} did not wake: ${trimTrailingPeriod(problem)}. The terminal was not opened.`,
  });
  return false;
}

async function openRailShellOption(option: RailShellDeviceOption): Promise<void> {
  if (option.disabled || openingServers.has(option.server)) return;
  openingServers.add(option.server);
  try {
    if (!(await ensureMachineAwake(option))) return;
    const folderPlan = option.server === HOME_SERVER
      ? option.folderPlan
      : refreshMachineFolderPlan(option.server, option.folderPlan, linkedMachines());
    const releaseHold = option.server === HOME_SERVER ? () => {} : holdMachine(option.server);
    try {
      const resolved = await resolveFolderPlan(option.server, folderPlan);
      if (!resolved.ok) {
        reportHeaderError({
          source: ADD_SESSION_ERROR_SOURCE,
          message: `${option.label} did not answer: ${trimTrailingPeriod(resolved.error)}. The terminal was not opened.`,
        });
        return;
      }
      const addAttempt = await addSessionAction({
        name: suggestSessionName(sessionNameBase(SHELL_AGENT_ID), option.server),
        path: resolved.path,
        agent: SHELL_AGENT_ID,
        server: option.server,
        failureWords: 'quick-add',
      });
      if (addAttempt.ok && addAttempt.reply.type === 'add-session-result' && addAttempt.reply.ok) {
        revealAddedSession(addAttempt.reply.sessionId);
      }
    } finally {
      releaseHold();
    }
  } finally {
    openingServers.delete(option.server);
  }
}

function startRailShellOption(option: RailShellDeviceOption): void {
  openRailShellOption(option).catch((error: unknown) => {
    reportHeaderError({
      source: ADD_SESSION_ERROR_SOURCE,
      message: `The terminal was not opened: ${describeFailure(error)}.`,
    });
  });
}

export {
  railShellControlView,
  railShellMenuOpen,
  setRailShellMenuOpen,
  startRailShellOption,
};
export type { RailShellControlView };
