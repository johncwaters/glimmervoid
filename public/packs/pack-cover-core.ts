import type { PackThemeSwatch } from '#shared/contracts/control/pack-messages.ts';

export type PackCoverView =
  | { kind: 'image'; url: string }
  | { kind: 'themes'; swatches: readonly PackThemeSwatch[] }
  | { kind: 'pattern'; glyphPath: string; iconUrl: string | null; tileSize: number; tilt: number };

type CoverSource = { packName: string; previewDataUrl: string | null; swatches: readonly PackThemeSwatch[]; iconUrl: string | null; glyphPath: string };

const MAX_COVER_THEMES = 2;
const TILE_SIZES = [30, 36, 42, 48];
const TILTS = [-35, -20, -8, 8, 20, 35];

function nameSeed(packName: string): number {
  return [...packName].reduce((seed, letter) => (seed * 31 + letter.charCodeAt(0)) >>> 0, 7);
}

export function packCoverOf(source: CoverSource): PackCoverView {
  if (source.previewDataUrl !== null) return { kind: 'image', url: source.previewDataUrl };
  if (source.swatches.length > 0) return { kind: 'themes', swatches: source.swatches.slice(0, MAX_COVER_THEMES) };
  const seed = nameSeed(source.packName);
  return { kind: 'pattern', glyphPath: source.glyphPath, iconUrl: source.iconUrl, tileSize: TILE_SIZES[seed % TILE_SIZES.length], tilt: TILTS[seed % TILTS.length] };
}
