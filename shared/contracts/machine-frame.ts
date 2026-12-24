import { z } from 'zod';
import { normalizedHttpUrl } from '../http-url.ts';
import { BUILT_IN_THEME_PALETTES } from '../theme-palettes.ts';
import { ThemePalette } from './theme-palette.ts';

const machineName = z.string().min(1).optional().catch(undefined);

const FrameView = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('session'),
    machineName,
    sessionId: z.string().min(1),
    phoneScreen: z.enum(['display']).optional().catch(undefined),
  }),
  z.object({
    kind: z.literal('add-session'),
    machineName,
    startBesideSessionId: z.string().min(1).optional().catch(undefined),
  }),
]);

const FramePrefs = z.object({
  nextAttentionKeyCode: z.string().optional().catch(undefined),
  phoneArrowPad: z.boolean().optional().catch(undefined),
  traceHiddenKinds: z.array(z.string()).optional().catch(undefined),
});

function colorsFromAnyRelease<Colors extends Record<string, string>>(colorSchemas: Readonly<Record<string, z.ZodType<string>>>, ownColors: Colors) {
  const colorEntries = Object.entries(colorSchemas).map(([name, color]) => [name, color.catch(ownColors[name])] as const);
  return z.object(Object.fromEntries(colorEntries)).catch(ownColors).transform((colors): Colors => ({ ...ownColors, ...colors }));
}

function paletteFromAnyRelease<Mode extends ThemePalette['mode']>(mode: Mode, ownPalette: ThemePalette) {
  return z.object({
    label: ThemePalette.shape.label.catch(ownPalette.label),
    mode: z.literal(mode),
    accentAnsiSlot: ThemePalette.shape.accentAnsiSlot.catch(ownPalette.accentAnsiSlot),
    chrome: colorsFromAnyRelease(ThemePalette.shape.chrome.shape, ownPalette.chrome),
    states: colorsFromAnyRelease(ThemePalette.shape.states.shape, ownPalette.states),
  });
}

const FrameTheme = z.object({
  id: z.string().min(1),
  palette: z.discriminatedUnion('mode', [
    paletteFromAnyRelease('dark', BUILT_IN_THEME_PALETTES.glimmer),
    paletteFromAnyRelease('light', BUILT_IN_THEME_PALETTES['glimmer-light']),
  ]),
});

export const ToFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('gv-frame-show'), view: FrameView }),
  z.object({ type: z.literal('gv-frame-visible'), isVisible: z.boolean(), visibleHeightPx: z.number().positive().nullable().catch(null) }),
  z.object({ type: z.literal('gv-frame-prefs'), theme: FrameTheme.nullable().catch(null), prefs: FramePrefs.catch({}) }),
]);

export const FromFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('gv-frame-ready'), protocol: z.number().int().positive() }),
  z.object({ type: z.literal('gv-frame-shortcut'), code: z.string().min(1), altKey: z.boolean(), metaKey: z.boolean(), shiftKey: z.boolean() }),
  z.object({ type: z.literal('gv-frame-session-started'), sessionId: z.string().min(1) }),
  z.object({ type: z.literal('gv-frame-session-gone'), sessionId: z.string().min(1) }),
  z.object({ type: z.literal('gv-frame-choose-machine') }),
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
