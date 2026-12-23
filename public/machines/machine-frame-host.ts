import { clock } from '#shared/clock.ts';
import type { LinkedMachine, LinkedMachineState } from '#shared/contracts/machines.ts';
import { parseFromFrame } from '#shared/contracts/machine-frame.ts';
import type { FrameView, FromFrame, ToFrame } from '#shared/contracts/machine-frame.ts';
import { flush } from 'solid-js';
import { onControlSocketChange } from '../control-ws.ts';
import { createSandboxedFrame } from '../SandboxedFrame.tsx';
import { linkedMachines, onMachinesApplied } from '../state/collections/machines.ts';
import { requestMachineFramePath } from '../state/machine-frame-path-request.ts';
import { onThemeShown } from '../theme.ts';
import { isModalOpen } from '../ui/modal-state.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { createRemoteFrameArea } from './RemoteNoticePanel.tsx';
import { namedView, remoteNoticeOf, viewToSendAgain } from './machine-frame-core.ts';
import type { FramePhase, RemoteNotice, RemoteView } from './machine-frame-core.ts';
import { applyShownFrameMessage, framePrefsMessage } from './machine-frame-messages.ts';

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
const AWAY_START_GRANT_MS = 120_000;
const NOT_READY_TEXT = 'It did not answer in time.';

const frameByMachineId = new Map<string, MachineFrame>();
const changeListeners = new Set<() => void>();
const notice = createSyncedSignal<RemoteNotice | null>(null);
const startGrantEndsAtMsByMachineId = new Map<string, number>();

interface RemoteViewNavigation {
  open: (view: RemoteView, focus: { takesFocus: boolean }) => void;
  chooseMachine: () => void;
}

type FrameFocus = { kind: 'settled' } | { kind: 'awaited'; from: Element | null } | { kind: 'withheld' };

let navigation: RemoteViewNavigation = { open: showRemoteView, chooseMachine: () => {} };

let shownView: RemoteView | null = null;
let isOnScreen = false;
let areaHost: HTMLElement | null = null;
let builtArea: ReturnType<typeof createRemoteFrameArea> | null = null;
let frameFocus: FrameFocus = { kind: 'settled' };
let isMachineListAwaited = false;
let machineListTimer: ReturnType<typeof setTimeout> | null = null;

function machineOf(machineId: string): LinkedMachine | null {
  return linkedMachines().find(({ machine }) => machine.id === machineId)?.machine ?? null;
}

function post(frame: MachineFrame, message: ToFrame): void {
  frame.element?.contentWindow?.postMessage(message, '*');
}

function isShownFrame(frame: MachineFrame): boolean {
  return shownView?.machineId === frame.machineId;
}

function tellVisibility(frame: MachineFrame): void {
  const isVisible = isOnScreen && isShownFrame(frame);
  frame.element?.toggleAttribute('inert', !isVisible || frameFocus.kind === 'withheld');
  if (frame.phase.kind === 'ready') post(frame, { type: 'gv-frame-visible', isVisible, visibleHeightPx: null });
}

function tellShownView(frame: MachineFrame): void {
  if (frame.phase.kind !== 'ready' || !shownView || !isShownFrame(frame)) return;
  post(frame, framePrefsMessage());
  tellVisibility(frame);
  post(frame, { type: 'gv-frame-show', view: namedView(shownView.view, machineOf(frame.machineId)?.name) });
  shownView = { ...shownView, view: viewToSendAgain(shownView.view) };
}

function sendUnsentStart(frame: MachineFrame): void {
  if (!frame.unsentStart) return;
  post(frame, { type: 'gv-frame-show', view: namedView(frame.unsentStart, machineOf(frame.machineId)?.name) });
  frame.unsentStart = null;
}

function limitStartGrant(machineId: string): void {
  startGrantEndsAtMsByMachineId.set(machineId, clock.nowMs() + AWAY_START_GRANT_MS);
}

function takeStartGrant(machineId: string): boolean {
  const endsAtMs = startGrantEndsAtMsByMachineId.get(machineId) ?? 0;
  startGrantEndsAtMsByMachineId.delete(machineId);
  return endsAtMs > clock.nowMs();
}

function leaveShownPicker(): void {
  if (shownView?.view.kind !== 'add-session') return;
  limitStartGrant(shownView.machineId);
  const frame = frameByMachineId.get(shownView.machineId);
  if (frame && shownView.view.startBesideSessionId !== undefined) frame.unsentStart = shownView.view;
}

function focusShownFrame(): void {
  const frame = shownView ? frameByMachineId.get(shownView.machineId) : undefined;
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
  builtArea?.frames.append(frame.element);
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

function paint(): void {
  const machine = shownView ? machineOf(shownView.machineId) : null;
  const shownFrame = shownView ? frameByMachineId.get(shownView.machineId) : undefined;
  builtArea?.area.toggleAttribute('data-shown', shownView !== null);
  for (const frame of frameByMachineId.values()) frame.element?.toggleAttribute('data-shown', frame === shownFrame && frame.phase.kind === 'ready');
  notice.update(shownView ? remoteNoticeOf(machine, shownFrame?.phase ?? { kind: 'opening' }) : null);
  flush();
}

function announceChange(): void {
  for (const listener of [...changeListeners]) listener();
}

function awaitMachineList(): void {
  isMachineListAwaited = true;
  if (machineListTimer !== null) clearTimeout(machineListTimer);
  machineListTimer = setTimeout(settleMachineList, MACHINE_LIST_GRACE_MS);
}

function settleMachineList(): void {
  if (machineListTimer !== null) clearTimeout(machineListTimer);
  machineListTimer = null;
  isMachineListAwaited = false;
  followMachines();
}

function followMachines(): void {
  for (const frame of [...frameByMachineId.values()]) {
    const machine = machineOf(frame.machineId);
    if (machine === null && isMachineListAwaited) continue;
    if (machine?.state !== frame.machineState) dropFrame(frame);
  }
  if (!shownView) return;
  const machine = machineOf(shownView.machineId);
  if (machine === null && !isMachineListAwaited) {
    hideRemoteView();
    announceChange();
    return;
  }
  if (machine?.state === 'connected' && !frameByMachineId.has(machine.id)) openFrame(machine);
  paint();
}

function noteFrameReady(frame: MachineFrame): void {
  if (frame.readyTimer !== null) clearTimeout(frame.readyTimer);
  frame.readyTimer = null;
  frame.phase = { kind: 'ready' };
  paint();
  sendUnsentStart(frame);
  if (isShownFrame(frame)) tellShownView(frame);
  if (!isShownFrame(frame)) tellVisibility(frame);
  focusShownFrame();
}

function isLeavingPicker(message: FromFrame): boolean {
  if (message.type === 'gv-frame-choose-machine') return !isModalOpen();
  return message.type === 'gv-frame-shortcut' && message.code === 'Escape';
}

function leavePicker(frame: MachineFrame, message: FromFrame): void {
  hideRemoteView();
  startGrantEndsAtMsByMachineId.delete(frame.machineId);
  announceChange();
  if (message.type === 'gv-frame-choose-machine') navigation.chooseMachine();
}

function applyFrameMessage(frame: MachineFrame, message: FromFrame): void {
  if (message.type === 'gv-frame-ready') {
    noteFrameReady(frame);
    return;
  }
  if (message.type === 'gv-frame-session-started' && takeStartGrant(frame.machineId)) {
    const isOperatorHere = isOnScreen && isShownFrame(frame);
    navigation.open({ machineId: frame.machineId, view: { kind: 'session', sessionId: message.sessionId } }, { takesFocus: isOperatorHere });
    if (isOperatorHere) return;
    frameFocus = { kind: 'withheld' };
    tellVisibility(frame);
    return;
  }
  if (!shownView || !isShownFrame(frame)) return;
  if (message.type === 'gv-frame-session-gone') {
    if (shownView.view.kind !== 'session' || shownView.view.sessionId !== message.sessionId) return;
    hideRemoteView();
    announceChange();
    return;
  }
  if (!isOnScreen) return;
  if (message.type === 'gv-frame-session-started') {
    shownView = { machineId: frame.machineId, view: { kind: 'session', sessionId: message.sessionId } };
    tellShownView(frame);
    announceChange();
    return;
  }
  if (shownView.view.kind === 'add-session' && isLeavingPicker(message)) {
    leavePicker(frame, message);
    return;
  }
  applyShownFrameMessage(message);
}

function receiveFromFrame(event: MessageEvent): void {
  const frame = [...frameByMachineId.values()].find(({ element }) => element !== null && element.contentWindow === event.source);
  if (!frame || event.origin !== 'null') return;
  const message = parseFromFrame(event.data);
  if (message) applyFrameMessage(frame, message);
}

function tryAgain(): void {
  const frame = shownView ? frameByMachineId.get(shownView.machineId) : undefined;
  if (frame) dropFrame(frame);
  followMachines();
}

function giveWithheldFocus(): void {
  if (frameFocus.kind === 'withheld' && shownView) showRemoteView(shownView, { takesFocus: true });
}

function buildArea(): ReturnType<typeof createRemoteFrameArea> {
  if (builtArea) return builtArea;
  builtArea = createRemoteFrameArea(notice.read, { onTryAgain: tryAgain, onPress: giveWithheldFocus });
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
  onThemeShown(() => {
    for (const frame of frameByMachineId.values()) if (frame.phase.kind === 'ready') post(frame, framePrefsMessage());
  });
  return builtArea;
}

function placeArea(): void {
  const { area } = buildArea();
  if (areaHost && area.parentElement !== areaHost) areaHost.append(area);
}

export function shownRemoteView(): RemoteView | null {
  return shownView;
}

export function isRemoteViewOnTop(): boolean {
  return shownView !== null && isOnScreen;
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

export function showRemoteView(nextView: RemoteView, { takesFocus }: { takesFocus: boolean }): void {
  leaveShownPicker();
  shownView = nextView;
  startGrantEndsAtMsByMachineId.delete(nextView.machineId);
  if (nextView.view.kind === 'add-session') startGrantEndsAtMsByMachineId.set(nextView.machineId, Infinity);
  frameFocus = takesFocus ? { kind: 'awaited', from: document.activeElement } : { kind: 'settled' };
  placeArea();
  followMachines();
  for (const frame of frameByMachineId.values()) if (!isShownFrame(frame)) tellVisibility(frame);
  const shownFrame = frameByMachineId.get(nextView.machineId);
  if (shownFrame) tellShownView(shownFrame);
  focusShownFrame();
}

export function hideRemoteView(): void {
  if (!shownView) return;
  leaveShownPicker();
  shownView = null;
  frameFocus = { kind: 'settled' };
  paint();
  for (const frame of frameByMachineId.values()) tellVisibility(frame);
}

export function hostRemoteView(host: HTMLElement): void {
  areaHost = host;
  isOnScreen = true;
  if (!shownView) return;
  if (shownView.view.kind === 'add-session') startGrantEndsAtMsByMachineId.set(shownView.machineId, Infinity);
  placeArea();
  for (const frame of frameByMachineId.values()) tellVisibility(frame);
}

export function takeRemoteViewOffScreen(): void {
  isOnScreen = false;
  if (shownView?.view.kind === 'add-session') limitStartGrant(shownView.machineId);
  for (const frame of frameByMachineId.values()) tellVisibility(frame);
}
