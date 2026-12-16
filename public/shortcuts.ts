import { flush } from 'solid-js';
import type { DashboardShortcutAction } from './shortcuts-core.ts';
import { shortcutChord, shortcutPlatformFor } from './shortcuts-core.ts';
import { createNextAttentionKeysElement, createShortcutKeysElement } from './ShortcutKeys.tsx';
import { getNextAttentionKeyCode } from './ui-prefs.ts';
import { createSyncedSignal } from './ui/store-signal.ts';

type ClaimedKeyAction = Extract<DashboardShortcutAction, 'show-board-change' | 'shell-focus'>;

const keyClaimTestByAction = new Map<ClaimedKeyAction, () => boolean>();

export function setKeyClaimTest(action: ClaimedKeyAction, claimTest: () => boolean) {
  keyClaimTestByAction.set(action, claimTest);
}

export function canClaimTerminalKey(action: DashboardShortcutAction) {
  if (action !== 'show-board-change' && action !== 'shell-focus') return true;
  return keyClaimTestByAction.get(action)?.() ?? false;
}

export const SHORTCUT_PLATFORM = shortcutPlatformFor(navigator.userAgent);

const nextAttentionKeyCode = createSyncedSignal(getNextAttentionKeyCode());

export function currentNextAttentionKeyCode() {
  return nextAttentionKeyCode.peek();
}

export function buildShortcutKeys(chord: readonly string[]) {
  return createShortcutKeysElement(chord);
}

export function buildNextAttentionKeys() {
  return createNextAttentionKeysElement(() => shortcutChord('next-attention', SHORTCUT_PLATFORM, nextAttentionKeyCode.read()));
}

export function applyNextAttentionKeyCode(keyCode: string) {
  nextAttentionKeyCode.update(() => keyCode);
  flush();
}
