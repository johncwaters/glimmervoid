import { z } from 'zod';
import { normalizedHttpUrl } from '../http-url.ts';
import { ThemePalette } from './theme-palette.ts';

const FrameView = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: z.string().min(1) }),
  z.object({ kind: z.literal('add-session') }),
  z.object({ kind: z.literal('whole-dashboard') }),
]);

const FramePrefs = z.object({
  nextAttentionKeyCode: z.string().optional(),
  phoneArrowPad: z.boolean().optional(),
  traceHiddenKinds: z.array(z.string()).optional(),
});

const FrameTheme = z.object({ id: z.string().min(1), palette: ThemePalette });

const ToFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('gv-frame-show'), view: FrameView }),
  z.object({ type: z.literal('gv-frame-visible'), isVisible: z.boolean(), visibleHeightPx: z.number().positive().nullable() }),
  z.object({ type: z.literal('gv-frame-prefs'), theme: FrameTheme, prefs: FramePrefs }),
]);

const FromFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('gv-frame-ready'), protocol: z.number().int().positive() }),
  z.object({ type: z.literal('gv-frame-shortcut'), code: z.string().min(1), altKey: z.boolean(), metaKey: z.boolean(), shiftKey: z.boolean() }),
  z.object({ type: z.literal('gv-frame-session-started'), sessionId: z.string().min(1) }),
  z.object({ type: z.literal('gv-frame-session-gone'), sessionId: z.string().min(1) }),
  z.object({ type: z.literal('gv-frame-copy'), text: z.string() }),
  z.object({ type: z.literal('gv-frame-open-link'), url: z.string().refine((url) => normalizedHttpUrl(url) !== null) }),
]);

export type FrameView = z.infer<typeof FrameView>;
export type FrameTheme = z.infer<typeof FrameTheme>;
export type FramePrefs = z.infer<typeof FramePrefs>;
export type ToFrame = z.infer<typeof ToFrame>;
export type FromFrame = z.infer<typeof FromFrame>;

export function parseToFrame(raw: unknown): ToFrame | null {
  return ToFrame.safeParse(raw).data ?? null;
}

export function parseFromFrame(raw: unknown): FromFrame | null {
  return FromFrame.safeParse(raw).data ?? null;
}
