import { packNameOfApprovalHash } from '#shared/pack-approval.ts';
import { remoteRowOf, sessionIdOfHash } from '#shared/session-link.ts';
import { reportHeaderError } from '../action-status.ts';
import { openMachineRow } from '../machines/machine-sessions.ts';
import { isPhoneShellActive, showPhoneScreen, showPhoneSession } from '../phone/phone-shell-gate.ts';
import { isSettingsHash } from '../settings-link.ts';
import { activateSettingsSection } from '../settings/settings-panel-bridge.ts';
import { openPackPage } from '../packs/pack-page-store.ts';
import { linkedMachines, onMachinesApplied } from '../state/collections/machines.ts';
import { PACKS_TAB_HASH } from '../state/collections/packs.ts';
import { sessionUIs } from '../session-card/card-registry.ts';
import { activateView, centerSessionInFocus } from './view-tabs.ts';

const LINK_ERROR_SOURCE = 'Session link';
let linkedSessionId: string | null = null;
let areMachinesListed = false;

function openMachineSessionNamedByLink(): void {
  const rowId = linkedSessionId;
  const machineId = rowId === null ? null : remoteRowOf(rowId)?.machineId;
  if (rowId === null || !machineId || !areMachinesListed) return;
  linkedSessionId = null;
  if (openMachineRow(rowId)) return;
  const machineName = linkedMachines().find(({ machine }) => machine.id === machineId)?.machine.name ?? machineId;
  reportHeaderError({ source: LINK_ERROR_SOURCE, message: `${machineName} is not connected or no longer has that session, so it could not be opened.` });
}

function openLinkedSession(): void {
  if (linkedSessionId !== null && remoteRowOf(linkedSessionId) !== null) {
    openMachineSessionNamedByLink();
    return;
  }
  if (linkedSessionId === null || !sessionUIs.has(linkedSessionId)) return;
  const sessionId = linkedSessionId;
  linkedSessionId = null;
  if (!showPhoneSession(sessionId)) centerSessionInFocus(sessionId);
}

function openLinkedSessionAfterSnapshot(): void {
  openLinkedSession();
  if (linkedSessionId !== null && remoteRowOf(linkedSessionId) === null) linkedSessionId = null;
}

function activateSessionHash(hash: string): boolean {
  const sessionId = sessionIdOfHash(hash);
  if (sessionId === null) return false;
  history.replaceState(history.state, '', `${location.pathname}${location.search}`);
  linkedSessionId = sessionId;
  openLinkedSession();
  return true;
}

function activatePacksHash(hash: string) {
  const packName = packNameOfApprovalHash(hash);
  if (packName === null && hash !== PACKS_TAB_HASH) return false;
  history.replaceState(history.state, '', `${location.pathname}${location.search}`);
  if (!showPhoneScreen('packs')) activateView('packs');
  if (packName !== null) openPackPage({ packName, slug: null });
  return true;
}

function activateSettingsHash(hash: string) {
  if (!isSettingsHash(hash)) return false;
  activateSettingsSection(null, null, hash);
  if (showPhoneScreen('settings')) return true;
  activateView('settings', { persist: false });
  return true;
}

function activateLocationHash(event: HashChangeEvent) {
  if (event.newURL !== location.href) return;
  if (activatePacksHash(location.hash) || activateSessionHash(location.hash)) return;
  activateSettingsHash(location.hash);
}

function wireHashRouting() {
  onMachinesApplied(({ type }) => {
    areMachinesListed = type === 'machines-snapshot' || type === 'machine-changed' || (areMachinesListed && type !== 'snapshot');
    openMachineSessionNamedByLink();
  });
  document.addEventListener('click', (event) => {
    if (!isPhoneShellActive() || event.defaultPrevented) return;
    const anchor = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
    if (!(anchor instanceof HTMLAnchorElement)) return;
    if (!activatePacksHash(anchor.hash) && !activateSessionHash(anchor.hash) && !activateSettingsHash(anchor.hash)) return;
    event.preventDefault();
  });
  window.addEventListener('hashchange', activateLocationHash);
}

export { activatePacksHash, activateSessionHash, activateSettingsHash, openLinkedSessionAfterSnapshot, wireHashRouting };
