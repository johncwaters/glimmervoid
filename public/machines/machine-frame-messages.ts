import type { FrameTheme, FromFrame, ToFrame } from '#shared/contracts/machine-frame.ts';
import { BUILT_IN_THEME_PALETTES } from '#shared/theme-palettes.ts';
import { reportHeaderError } from '../action-status.ts';
import { writeClipboardText } from '../dom-helpers.ts';
import { openExternalUrl } from '../external-link.ts';
import { packsSnapshot } from '../state/collections/packs.ts';
import { currentThemeColors } from '../theme.ts';
import { getNextAttentionKeyCode, getTraceHiddenKinds, isPhoneArrowPad } from '../ui-prefs.ts';

type FrameShortcut = Extract<FromFrame, { type: 'gv-frame-shortcut' }>;

const DEFAULT_THEME_ID = 'glimmer';
const COPY_REFUSED_TEXT = 'This browser did not let the dashboard write the clipboard.';

let runFrameShortcut: (shortcut: FrameShortcut) => void = () => {};

export function setFrameShortcutRunner(runner: (shortcut: FrameShortcut) => void): void {
  runFrameShortcut = runner;
}

function frameTheme(): FrameTheme {
  const shownThemeId = currentThemeColors().id ?? DEFAULT_THEME_ID;
  const palette = BUILT_IN_THEME_PALETTES[shownThemeId] ?? packsSnapshot()?.themes.find(({ id }) => id === shownThemeId)?.palette;
  if (palette) return { id: shownThemeId, palette };
  return { id: DEFAULT_THEME_ID, palette: BUILT_IN_THEME_PALETTES[DEFAULT_THEME_ID] };
}

export function framePrefsMessage(): ToFrame {
  return {
    type: 'gv-frame-prefs',
    theme: frameTheme(),
    prefs: { nextAttentionKeyCode: getNextAttentionKeyCode(), phoneArrowPad: isPhoneArrowPad(), traceHiddenKinds: [...getTraceHiddenKinds()] },
  };
}

function reportCopyRefused(): void {
  reportHeaderError({ source: 'Copy', message: COPY_REFUSED_TEXT });
}

function copyFromFrame(text: string): void {
  const write = writeClipboardText(text);
  if (!write) {
    reportCopyRefused();
    return;
  }
  write.catch(reportCopyRefused);
}

export function applyShownFrameMessage(message: FromFrame): void {
  if (message.type === 'gv-frame-copy') copyFromFrame(message.text);
  if (message.type === 'gv-frame-open-link') openExternalUrl(message.url);
  if (message.type === 'gv-frame-shortcut') runFrameShortcut(message);
}
