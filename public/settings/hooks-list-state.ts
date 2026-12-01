import { flush } from 'solid-js';
import type { HookRecord } from '../hooks-view-core.ts';
import deleteHookAction from '../state/actions/delete-hook.ts';
import saveHookAction from '../state/actions/save-hook.ts';
import { requestHooksReport } from '../state/collections/hooks.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';

type RowRequest = { tone: 'busy' | 'error'; text: string };

export const hooksFilter = createSyncedSignal('');
export const isHookEditorOpen = createSyncedSignal(false);

const openPreviewIds = new Set<string>();
const rowRequestById = createSyncedSignal<ReadonlyMap<string, RowRequest>>(new Map());

let newHookButton: HTMLButtonElement | null = null;
let isNewHookFocusOwed = false;

export function isPreviewOpen(hookId: string): boolean {
  return openPreviewIds.has(hookId);
}

export function notePreviewToggled(hookId: string, isOpen: boolean): void {
  if (isOpen) { openPreviewIds.add(hookId); return; }
  openPreviewIds.delete(hookId);
}

export function rowRequestOf(hookId: string): RowRequest | null {
  return rowRequestById.read().get(hookId) ?? null;
}

function recordRowRequest(hookId: string, request: RowRequest | null): void {
  const next = new Map(rowRequestById.peek());
  next.delete(hookId);
  if (request) next.set(hookId, request);
  rowRequestById.update(next);
}

export async function saveHookRecord(hook: Record<string, unknown>): Promise<string | null> {
  const saveOutcome = await saveHookAction({ hook });
  return saveOutcome.ok ? null : saveOutcome.error.message;
}

export async function deleteHookRecord(hook: Pick<HookRecord, 'id' | 'name'>): Promise<string | null> {
  const deleteOutcome = await deleteHookAction({ id: hook.id, name: hook.name });
  return deleteOutcome.ok ? null : deleteOutcome.error.message;
}

export async function runRowRequest(hookId: string, perform: () => Promise<string | null>, busyText: string): Promise<void> {
  recordRowRequest(hookId, { tone: 'busy', text: busyText });
  const failureText = await perform();
  recordRowRequest(hookId, failureText ? { tone: 'error', text: failureText } : null);
  flush();
  requestHooksReport({ force: true });
}

export function settleToggle(row: HTMLElement | undefined, isEnabled: boolean): void {
  const toggle = row?.querySelector<HTMLInputElement>('.hooks-row-actions input');
  if (!toggle) return;
  toggle.checked = isEnabled;
  if (document.activeElement === document.body) toggle.focus();
}

export function placeNewHookButton(button: HTMLButtonElement | null): void {
  newHookButton = button;
  if (!button || !isNewHookFocusOwed) return;
  isNewHookFocusOwed = false;
  if (document.activeElement === document.body) button.focus();
}

export function focusNewHook(): void {
  isNewHookFocusOwed = !newHookButton;
  newHookButton?.focus();
}
