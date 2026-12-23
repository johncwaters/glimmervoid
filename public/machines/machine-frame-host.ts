import type { LinkedMachine, LinkedMachineState } from '#shared/contracts/machines.ts';
import { parseFromFrame } from '#shared/contracts/machine-frame.ts';
import type { FrameView, FromFrame, ToFrame } from '#shared/contracts/machine-frame.ts';
import { flush } from 'solid-js';
import { onControlSocketChange } from '../control-ws.ts';
import { onLayoutChange } from '../form-factor.ts';
import { createSandboxedFrame } from '../SandboxedFrame.tsx';
import { linkedMachines, onMachinesApplied } from '../state/collections/machines.ts';
import { requestMachineFramePath } from '../state/machine-frame-path-request.ts';
import { onThemeShown } from '../theme.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { createRemoteLayer } from './RemoteNoticePanel.tsx';
import type { RemoteLayer } from './RemoteNoticePanel.tsx';
import { namedView, onPhoneScreen, remoteNoticeOf } from './machine-frame-core.ts';
import type { FramePhase, PhoneFrameScreen, RemoteNotice, RemoteView } from './machine-frame-core.ts';
import { applyShownFrameMessage, framePrefsMessage } from './machine-frame-messages.ts';
import { closePickerLayer, isLayerCovered, openPickerLayer, placeRemoteLayer, setPageSlot } from './remote-layer.ts';
import type { PickerBox } from './remote-layer.ts';
import { dropStartGrant, grantStart, limitStartGrant, takeStartGrant } from './start-grants.ts';

interface MachineFrame {
  machineId: string;
  machineState: LinkedMachineState;
  phase: FramePhase;
  path: string | null;
  element: HTMLIFrameElement | null;
  readyTimer: ReturnType<typeof setTimeout> | null;
  unsentStart: FrameView | null;
}

const READY_DEADLINE_MS = 30_000;
const MACHINE_LIST_GRACE_MS = 5_000;
const NOT_READY_TEXT = 'It did not answer in time.';

const frameByMachineId = new Map<string, MachineFrame>();
const changeListeners = new Set<() => void>();
const notice = createSyncedSignal<RemoteNotice | null>(null);

interface MachineChoiceRequest {
  machineId: string;
  isMachineListOpen: boolean;
}

interface RemoteViewNavigation {
  open: (view: RemoteView, focus: { takesFocus: boolean }) => void;
  chooseMachine: (request: MachineChoiceRequest) => void;
}

type FrameFocus = { kind: 'settled' } | { kind: 'awaited'; from: Element | null } | { kind: 'withheld' };

type PageView = RemoteView & { sentView: FrameView | null };

let navigation: RemoteViewNavigation = { open: showRemoteView, chooseMachine: () => {} };

let pageView: PageView | null = null;
let isOnScreen = false;
let hostedPhoneScreen: PhoneFrameScreen;
let picker: { machineId: string; opener: Element | null } | null = null;
let awaitedFrame: { machineId: string; onPhase: (phase: FramePhase) => void } | null = null;
let builtLayer: RemoteLayer | null = null;
let frameFocus: FrameFocus = { kind: 'settled' };
let machineListTimer: ReturnType<typeof setTimeout> | null = null;

function machineOf(machineId: string): LinkedMachine | null {
  return linkedMachines().find(({ machine }) => machine.id === machineId)?.machine ?? null;
}

function post(frame: MachineFrame, message: ToFrame): void {
  frame.element?.contentWindow?.postMessage(message, '*');
}

function isPicker(frame: MachineFrame): boolean {
  return picker?.machineId === frame.machineId;
}

function isPage(frame: MachineFrame): boolean {
  return pageView?.machineId === frame.machineId && !isPicker(frame);
}

function isOnTop(frame: MachineFrame): boolean {
  return picker ? isPicker(frame) : isPage(frame) && isOnScreen;
}

function topFrame(): MachineFrame | undefined {
  return [...frameByMachineId.values()].find(isOnTop);
}

function tellVisibility(frame: MachineFrame): void {
  const isWithheld = frameFocus.kind === 'withheld' && !isPicker(frame);
  frame.element?.toggleAttribute('inert', !isOnTop(frame) || isWithheld);
  if (frame.phase.kind === 'ready') post(frame, { type: 'gv-frame-visible', isVisible: isPicker(frame) || (isPage(frame) && isOnScreen), visibleHeightPx: null });
}

function tellEveryVisibility(): void {
  for (const frame of frameByMachineId.values()) tellVisibility(frame);
}

function sendView(frame: MachineFrame, view: FrameView): void {
  post(frame, framePrefsMessage());
  tellVisibility(frame);
  post(frame, { type: 'gv-frame-show', view: namedView(view, machineOf(frame.machineId)?.name) });
}

function pickerOrPageViewOf(frame: MachineFrame): FrameView | null {
  if (isPicker(frame)) return { kind: 'add-session' };
  return pageView && isPage(frame) ? onPhoneScreen(pageView.view, hostedPhoneScreen) : null;
}

function tellShownView(frame: MachineFrame): void {
  if (frame.phase.kind !== 'ready') return;
  const view = pickerOrPageViewOf(frame);
  if (view === null) {
    tellVisibility(frame);
    return;
  }
  if (pageView && isPage(frame)) pageView = { ...pageView, sentView: view };
  sendView(frame, view);
}

function sendUnsentStart(frame: MachineFrame): void {
  if (!frame.unsentStart) return;
  post(frame, { type: 'gv-frame-show', view: namedView(frame.unsentStart, machineOf(frame.machineId)?.name) });
  frame.unsentStart = null;
}

function leaveShownStart(): void {
  if (pageView?.view.kind !== 'add-session') return;
  limitStartGrant(pageView.machineId);
  const frame = frameByMachineId.get(pageView.machineId);
  if (frame && pageView.sentView === null) frame.unsentStart = pageView.view;
}

function focusShownFrame(): void {
  const frame = topFrame();
  if (frameFocus.kind !== 'awaited' || frame?.phase.kind !== 'ready') return;
  const isFocusElsewhere = document.activeElement !== document.body && document.activeElement !== frameFocus.from;
  frameFocus = { kind: 'settled' };
  if (!isFocusElsewhere) frame.element?.focus({ preventScroll: true });
}

function dropElement(frame: MachineFrame): void {
  if (frame.readyTimer !== null) clearTimeout(frame.readyTimer);
  frame.readyTimer = null;
  frame.element?.remove();
  frame.element = null;
  frame.path = null;
}

function dropFrame(frame: MachineFrame): void {
  dropElement(frame);
  frameByMachineId.delete(frame.machineId);
}

function failFrame(frame: MachineFrame, reasonText: string): void {
  dropElement(frame);
  frame.unsentStart = null;
  frame.phase = { kind: 'failed', reasonText };
  paint();
}

function loadFrame(frame: MachineFrame, path: string): void {
  dropElement(frame);
  frame.path = path;
  frame.phase = { kind: 'opening' };
  frame.element = createSandboxedFrame({ source: { kind: 'url', url: path }, className: 'remote-view-frame', title: `${machineOf(frame.machineId)?.name ?? 'Another machine'} dashboard`, allowsScripts: true });
  frame.readyTimer = setTimeout(() => failFrame(frame, NOT_READY_TEXT), READY_DEADLINE_MS);
  builtLayer?.frames.append(frame.element);
  tellVisibility(frame);
  paint();
}

async function askForPath(frame: MachineFrame): Promise<void> {
  const answer = await requestMachineFramePath(frame.machineId);
  if (frameByMachineId.get(frame.machineId) !== frame) return;
  if (answer.kind === 'path') {
    if (answer.path !== frame.path) loadFrame(frame, answer.path);
    return;
  }
  if (answer.kind === 'unanswered' && frame.element !== null) return;
  failFrame(frame, answer.reasonText);
}

function refreshPath(frame: MachineFrame): void {
  askForPath(frame).catch(() => { failFrame(frame, NOT_READY_TEXT); });
}

function openFrame(machine: LinkedMachine): void {
  const frame: MachineFrame = { machineId: machine.id, machineState: machine.state, phase: { kind: 'opening' }, path: null, element: null, readyTimer: null, unsentStart: null };
  frameByMachineId.set(machine.id, frame);
  refreshPath(frame);
}

function placementOf(frame: MachineFrame): 'picker' | 'page' | null {
  if (frame.phase.kind !== 'ready') return null;
  if (isPicker(frame)) return 'picker';
  return isPage(frame) && isOnScreen ? 'page' : null;
}

function paintFrame(frame: MachineFrame): void {
  const placement = placementOf(frame);
  if (placement === null) {
    frame.element?.removeAttribute('data-shown');
    return;
  }
  frame.element?.setAttribute('data-shown', placement);
}

function phaseOf(machineId: string): FramePhase {
  return frameByMachineId.get(machineId)?.phase ?? { kind: 'opening' };
}

function paint(): void {
  builtLayer?.layer.toggleAttribute('data-shown', pageView !== null && isOnScreen);
  for (const frame of frameByMachineId.values()) paintFrame(frame);
  notice.update(pageView ? remoteNoticeOf(machineOf(pageView.machineId), phaseOf(pageView.machineId)) : null);
  flush();
  if (picker && phaseOf(picker.machineId).kind !== 'ready') returnToHomePicker({ machineId: picker.machineId, isMachineListOpen: false });
  awaitedFrame?.onPhase(phaseOf(awaitedFrame.machineId));
}

function announceChange(): void {
  for (const listener of [...changeListeners]) listener();
}

function awaitMachineList(): void {
  if (machineListTimer !== null) clearTimeout(machineListTimer);
  machineListTimer = setTimeout(settleMachineList, MACHINE_LIST_GRACE_MS);
}

function settleMachineList(): void {
  if (machineListTimer !== null) clearTimeout(machineListTimer);
  machineListTimer = null;
  followMachines();
}

function openWantedFrames(): void {
  for (const machineId of [pageView?.machineId, picker?.machineId, awaitedFrame?.machineId]) {
    const machine = machineId === undefined ? null : machineOf(machineId);
    if (machine?.state === 'connected' && !frameByMachineId.has(machine.id)) openFrame(machine);
  }
}

function followMachines(): void {
  const isMachineListAwaited = machineListTimer !== null;
  for (const frame of [...frameByMachineId.values()]) {
    const machine = machineOf(frame.machineId);
    if (machine === null && isMachineListAwaited) continue;
    if (machine?.state !== frame.machineState) dropFrame(frame);
  }
  if (pageView && machineOf(pageView.machineId) === null && !isMachineListAwaited) {
    hideRemoteView();
    announceChange();
  }
  openWantedFrames();
  paint();
}

function noteFrameReady(frame: MachineFrame): void {
  if (frame.readyTimer !== null) clearTimeout(frame.readyTimer);
  frame.readyTimer = null;
  frame.phase = { kind: 'ready' };
  sendUnsentStart(frame);
  const isStartInterrupted = isPage(frame) && pageView?.view.kind === 'add-session' && pageView.sentView !== null;
  const isOperatorHere = isOnTop(frame) && !(builtLayer && isLayerCovered(builtLayer));
  if (isStartInterrupted) leavePicker(frame.machineId);
  if (isStartInterrupted && isOperatorHere) navigation.chooseMachine({ machineId: frame.machineId, isMachineListOpen: false });
  tellShownView(frame);
  paint();
  focusShownFrame();
}

function closePicker({ returnsFocus }: { returnsFocus: boolean }): void {
  if (!picker || !builtLayer) return;
  const { machineId, opener } = picker;
  picker = null;
  frameFocus = { kind: 'settled' };
  closePickerLayer(builtLayer);
  if (pageView?.machineId === machineId) leaveStartPage();
  const frame = frameByMachineId.get(machineId);
  if (frame) tellShownView(frame);
  tellEveryVisibility();
  paint();
  if (returnsFocus && opener instanceof HTMLElement) opener.focus({ preventScroll: true });
}

function leaveStartPage(): void {
  if (pageView?.view.kind !== 'add-session') return;
  hideRemoteView();
  announceChange();
}

function leavePicker(machineId: string): void {
  if (picker?.machineId === machineId) closePicker({ returnsFocus: true });
  if (pageView?.machineId === machineId) leaveStartPage();
  dropStartGrant(machineId);
}

function returnToHomePicker(request: MachineChoiceRequest): void {
  leavePicker(request.machineId);
  navigation.chooseMachine(request);
}

function openStartedSession(frame: MachineFrame, sessionId: string): void {
  const isOperatorHere = isOnTop(frame);
  const isPickerOfAnother = picker !== null && !isPicker(frame);
  if (isPicker(frame)) closePicker({ returnsFocus: false });
  navigation.open({ machineId: frame.machineId, view: { kind: 'session', sessionId } }, { takesFocus: isOperatorHere });
  if (isOperatorHere || isPickerOfAnother) return;
  frameFocus = { kind: 'withheld' };
  tellVisibility(frame);
}

function followStartInShownSession(frame: MachineFrame, sessionId: string): void {
  pageView = { machineId: frame.machineId, view: { kind: 'session', sessionId }, sentView: null };
  tellShownView(frame);
  announceChange();
}

function applySessionGone(sessionId: string): void {
  if (pageView?.view.kind !== 'session' || pageView.view.sessionId !== sessionId) return;
  hideRemoteView();
  announceChange();
}

function applyPickerMessage(frame: MachineFrame, message: FromFrame): boolean {
  const isPickerShown = isPicker(frame) || pageView?.view.kind === 'add-session';
  if (!isPickerShown || (builtLayer && isLayerCovered(builtLayer))) return false;
  if (message.type === 'gv-frame-choose-machine') {
    returnToHomePicker({ machineId: frame.machineId, isMachineListOpen: true });
    return true;
  }
  if (message.type !== 'gv-frame-shortcut' || message.code !== 'Escape') return false;
  leavePicker(frame.machineId);
  return true;
}

function applySessionStarted(frame: MachineFrame, sessionId: string): void {
  if (takeStartGrant(frame.machineId)) {
    openStartedSession(frame, sessionId);
    return;
  }
  if (isOnTop(frame)) followStartInShownSession(frame, sessionId);
}

function applyFrameMessage(frame: MachineFrame, message: FromFrame): void {
  switch (message.type) {
    case 'gv-frame-ready':
      noteFrameReady(frame);
      return;
    case 'gv-frame-session-started':
      applySessionStarted(frame, message.sessionId);
      return;
    case 'gv-frame-session-gone':
      if (pageView?.machineId === frame.machineId) applySessionGone(message.sessionId);
      return;
    default:
      if (isOnTop(frame) && !applyPickerMessage(frame, message)) applyShownFrameMessage(message);
  }
}

function receiveFromFrame(event: MessageEvent): void {
  const frame = [...frameByMachineId.values()].find(({ element }) => element !== null && element.contentWindow === event.source);
  if (!frame || event.origin !== 'null') return;
  const message = parseFromFrame(event.data);
  if (message) applyFrameMessage(frame, message);
}

function tryAgain(): void {
  const frame = pageView ? frameByMachineId.get(pageView.machineId) : undefined;
  if (frame) dropFrame(frame);
  followMachines();
}

function giveWithheldFocus(): void {
  if (frameFocus.kind === 'withheld' && pageView) showRemoteView(pageView, { takesFocus: true });
}

function cancelPicker(): void {
  if (picker) leavePicker(picker.machineId);
}

function followHome(): void {
  window.addEventListener('message', receiveFromFrame);
  onMachinesApplied((message) => {
    if (message.type === 'snapshot') return awaitMachineList();
    if (message.type === 'machines-snapshot') return settleMachineList();
    followMachines();
  });
  onControlSocketChange((change) => {
    if (change !== 'opened') return;
    for (const frame of frameByMachineId.values()) refreshPath(frame);
  });
  onLayoutChange(() => {
    if (picker) returnToHomePicker({ machineId: picker.machineId, isMachineListOpen: false });
  });
  onThemeShown(() => {
    for (const frame of frameByMachineId.values()) if (frame.phase.kind === 'ready') post(frame, framePrefsMessage());
  });
}

function placedLayer(): RemoteLayer {
  if (!builtLayer) {
    builtLayer = createRemoteLayer(notice.read, { onTryAgain: tryAgain, onPressPage: giveWithheldFocus, onEscape: cancelPicker });
    followHome();
  }
  placeRemoteLayer(builtLayer);
  return builtLayer;
}

export function shownRemoteView(): RemoteView | null {
  return pageView;
}

export function isRemoteViewOnTop(): boolean {
  return pageView !== null && isOnScreen;
}

export function onRemoteViewChanged(listener: () => void): void {
  changeListeners.add(listener);
}

export function setRemoteViewNavigation(nextNavigation: RemoteViewNavigation): void {
  navigation = nextNavigation;
}

export function openRemoteView(view: RemoteView): void {
  navigation.open(view, { takesFocus: true });
}

export function showRemoteView({ machineId, view }: RemoteView, { takesFocus }: { takesFocus: boolean }): void {
  leaveShownStart();
  pageView = { machineId, view, sentView: null };
  dropStartGrant(machineId);
  if (view.kind === 'add-session') grantStart(machineId);
  frameFocus = takesFocus ? { kind: 'awaited', from: document.activeElement } : { kind: 'settled' };
  placedLayer();
  followMachines();
  tellEveryVisibility();
  const shownFrame = frameByMachineId.get(machineId);
  if (shownFrame && isPage(shownFrame)) tellShownView(shownFrame);
  focusShownFrame();
}

export function hideRemoteView(): void {
  if (!pageView) return;
  leaveShownStart();
  pageView = null;
  frameFocus = { kind: 'settled' };
  tellEveryVisibility();
  paint();
}

export function hostRemoteView(slot: HTMLElement, phoneScreen?: PhoneFrameScreen): void {
  const isPressedAgain = isOnScreen;
  setPageSlot(slot);
  isOnScreen = true;
  hostedPhoneScreen = phoneScreen;
  if (!pageView) return;
  if (pageView.view.kind === 'add-session') grantStart(pageView.machineId);
  placedLayer();
  tellEveryVisibility();
  paint();
  const { sentView } = pageView;
  const isOtherScreen = sentView?.kind === 'session' && sentView.phoneScreen !== phoneScreen;
  const frame = frameByMachineId.get(pageView.machineId);
  if (frame && isPage(frame) && sentView?.kind === 'session' && (isPressedAgain || isOtherScreen)) tellShownView(frame);
}

export function takeRemoteViewOffScreen(): void {
  isOnScreen = false;
  hostedPhoneScreen = undefined;
  if (pageView?.view.kind === 'add-session') limitStartGrant(pageView.machineId);
  tellEveryVisibility();
  paint();
}

export function awaitRemoteFrame(machineId: string, onPhase: (phase: FramePhase) => void): () => void {
  const awaited = { machineId, onPhase };
  const failedFrame = frameByMachineId.get(machineId);
  if (failedFrame?.phase.kind === 'failed') dropFrame(failedFrame);
  awaitedFrame = awaited;
  placedLayer();
  followMachines();
  return () => {
    if (awaitedFrame === awaited) awaitedFrame = null;
  };
}

export function showRemotePicker(machineId: string, box: PickerBox): void {
  picker = { machineId, opener: document.activeElement };
  grantStart(machineId);
  openPickerLayer(placedLayer(), box);
  frameFocus = { kind: 'awaited', from: picker.opener };
  const frame = frameByMachineId.get(machineId);
  if (frame) tellShownView(frame);
  tellEveryVisibility();
  paint();
  focusShownFrame();
}
