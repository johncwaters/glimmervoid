import type { PackThemeSwatch } from '#shared/contracts/control/pack-messages.ts';

export type PatternCoverView = { kind: 'pattern'; glyphPath: string; iconUrl: string | null; tileSize: number; tilt: number };

export type PackCoverView =
  | { kind: 'image'; url: string; coverOnFailure: PatternCoverView }
  | { kind: 'themes'; swatches: readonly PackThemeSwatch[] }
  | PatternCoverView;

type CoverSource = { packName: string; previewUrl: string | null; swatches: readonly PackThemeSwatch[]; iconUrl: string | null; glyphPath: string };

const MAX_COVER_THEMES = 2;
const TILE_SIZES = [30, 36, 42, 48];
const TILTS = [-35, -20, -8, 8, 20, 35];

function nameSeed(packName: string): number {
  return [...packName].reduce((seed, letter) => (seed * 31 + letter.charCodeAt(0)) >>> 0, 7);
}

function patternCoverOf(source: CoverSource, iconUrl: string | null): PatternCoverView {
  const seed = nameSeed(source.packName);
  return { kind: 'pattern', glyphPath: source.glyphPath, iconUrl, tileSize: TILE_SIZES[seed % TILE_SIZES.length], tilt: TILTS[seed % TILTS.length] };
}

export function packCoverOf(source: CoverSource): PackCoverView {
  if (source.previewUrl !== null) return { kind: 'image', url: source.previewUrl, coverOnFailure: patternCoverOf(source, null) };
  if (source.swatches.length > 0) return { kind: 'themes', swatches: source.swatches.slice(0, MAX_COVER_THEMES) };
  return patternCoverOf(source, source.iconUrl);
}
