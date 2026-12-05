export const QUIET_VOID_WIDTH = 150;
export const QUIET_VOID_HEIGHT = 105;

const FAR_TILE_WIDTH = 200;
const FAR_STAR_COUNT = 70;
const MID_STAR_COUNT = 26;
const MID_TWINKLE_SECONDS = 7;
const STAR_SEED = 23;
const NEBULA_CENTER_X = 105;
const NEBULA_CENTER_Y = 30;
const NEBULA_RADIUS_X = 38;
const NEBULA_RADIUS_Y = 14;
const NEBULA_TILT = 0.25;
const MARK_CENTER_X = 75;
const MARK_CENTER_Y = 52;
const MARK_SCALE = 0.34;
type MarkPoint = readonly [number, number];
const MARK_CHEVRONS: readonly (readonly [MarkPoint, MarkPoint, MarkPoint])[] = [
  [[33, 29], [50, 12], [67, 29]],
  [[71, 33], [88, 50], [71, 67]],
  [[67, 71], [50, 88], [33, 71]],
  [[29, 67], [12, 50], [29, 33]],
];

type Pixel = { x: number; y: number };
type TwinklingPixel = Pixel & { delaySeconds: number; isViolet: boolean };

interface SceneRect extends Pixel {
  size: number;
  className: string;
  fillOpacity?: number;
}

interface ScenePath {
  d: string;
  className: string;
}

interface QuietVoidScene {
  paths: ScenePath[];
  rects: SceneRect[];
}

const SHOOTING_STAR_TRAIL_LENGTH = 7;
const FLARING_STARS: readonly (Pixel & { delaySeconds: number })[] = [{ x: 22, y: 20, delaySeconds: 1 }, { x: 128, y: 82, delaySeconds: 4 }];

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

function pixelPath(pixels: readonly Pixel[]): string {
  return pixels.map((pixel) => `M${pixel.x} ${pixel.y}h1v1h-1z`).join('');
}

function farTilePixels(random: () => number): Pixel[] {
  return Array.from({ length: FAR_STAR_COUNT }, () => ({ x: Math.floor(random() * FAR_TILE_WIDTH), y: Math.floor(random() * QUIET_VOID_HEIGHT) }));
}

function nebulaPixels(random: () => number): { thin: Pixel[]; dense: Pixel[] } {
  const thin: Pixel[] = [];
  const dense: Pixel[] = [];
  for (let row = 0; row < QUIET_VOID_HEIGHT; row += 1) {
    for (let column = 0; column < QUIET_VOID_WIDTH; column += 1) {
      const offsetX = (column - NEBULA_CENTER_X) / NEBULA_RADIUS_X;
      const offsetY = (row - NEBULA_CENTER_Y - (column - NEBULA_CENTER_X) * NEBULA_TILT) / NEBULA_RADIUS_Y;
      const density = Math.exp(-(offsetX * offsetX + offsetY * offsetY)) * (0.75 + random() * 0.5);
      const isOnDitherGrid = (column + row) % 2 === 0;
      if (density <= (isOnDitherGrid ? 0.35 : 0.6)) continue;
      (density > 0.7 ? dense : thin).push({ x: column, y: row });
    }
  }
  return { thin, dense };
}

function midStarPixels(random: () => number): TwinklingPixel[] {
  return Array.from({ length: MID_STAR_COUNT }, () => {
    const isViolet = random() < 0.3;
    return { x: Math.floor(random() * QUIET_VOID_WIDTH), y: Math.floor(random() * QUIET_VOID_HEIGHT), isViolet, delaySeconds: Number((random() * MID_TWINKLE_SECONDS).toFixed(1)) };
  });
}

function markPoint([markX, markY]: MarkPoint): Pixel {
  return { x: Math.round(MARK_CENTER_X + (markX - 50) * MARK_SCALE), y: Math.round(MARK_CENTER_Y + (markY - 50) * MARK_SCALE) };
}

function dottedLinePixels(start: Pixel, end: Pixel): Pixel[] {
  const steps = Math.max(Math.abs(end.x - start.x), Math.abs(end.y - start.y));
  const pixels: Pixel[] = [];
  for (let step = 1; step < steps; step += 2) {
    pixels.push({ x: Math.round(start.x + (end.x - start.x) * step / steps), y: Math.round(start.y + (end.y - start.y) * step / steps) });
  }
  return pixels;
}

function markConstellation(): { linePixels: Pixel[]; stars: TwinklingPixel[] } {
  const linePixels: Pixel[] = [];
  const stars: TwinklingPixel[] = [];
  for (const chevron of MARK_CHEVRONS) {
    const [start, apex, end] = [markPoint(chevron[0]), markPoint(chevron[1]), markPoint(chevron[2])];
    linePixels.push(...dottedLinePixels(start, apex), ...dottedLinePixels(apex, end));
    for (const point of [start, apex, end]) stars.push({ ...point, isViolet: false, delaySeconds: (point.x * 7 + point.y) % MID_TWINKLE_SECONDS });
  }
  return { linePixels, stars };
}

function delayClass(delaySeconds: number): string {
  return `quiet-void-delay-${Math.floor(delaySeconds) % MID_TWINKLE_SECONDS}`;
}

function pixelRect(pixel: Pixel, className: string): SceneRect {
  return { x: pixel.x, y: pixel.y, size: 1, className };
}

function flaringStarRects(star: Pixel & { delaySeconds: number }): SceneRect[] {
  const flare = `quiet-void-flare ${delayClass(star.delaySeconds)}`;
  const armAt = (reach: number, className: string): SceneRect[] => [
    pixelRect({ x: star.x - reach, y: star.y }, className),
    pixelRect({ x: star.x + reach, y: star.y }, className),
    pixelRect({ x: star.x, y: star.y - reach }, className),
    pixelRect({ x: star.x, y: star.y + reach }, className),
  ];
  return [pixelRect(star, 'quiet-void-bright'), ...armAt(1, `${flare} quiet-void-star`), ...armAt(2, `${flare} quiet-void-far`)];
}

function markCoreRects(core: Pixel): SceneRect[] {
  const glow = 'quiet-void-core quiet-void-core-glow';
  return [
    { x: core.x - 1, y: core.y - 1, size: 3, className: 'quiet-void-core quiet-void-violet' },
    pixelRect(core, 'quiet-void-core quiet-void-core-light'),
    pixelRect({ x: core.x, y: core.y - 2 }, glow),
    pixelRect({ x: core.x, y: core.y + 2 }, glow),
    pixelRect({ x: core.x - 2, y: core.y }, glow),
    pixelRect({ x: core.x + 2, y: core.y }, glow),
  ];
}

function shootingStarRects(): SceneRect[] {
  return Array.from({ length: SHOOTING_STAR_TRAIL_LENGTH }, (_, index) => ({
    x: 120 + index,
    y: 14 - Math.floor(index / 2),
    size: 1,
    className: index === 0 ? 'quiet-void-shooting quiet-void-bright' : 'quiet-void-shooting quiet-void-star',
    fillOpacity: Number((1 - index / SHOOTING_STAR_TRAIL_LENGTH).toFixed(2)),
  }));
}

function twinklingRect(star: TwinklingPixel): SceneRect {
  return pixelRect(star, `quiet-void-twinkle ${delayClass(star.delaySeconds)} ${star.isViolet ? 'quiet-void-violet' : 'quiet-void-star'}`);
}

export function buildQuietVoidScene(): QuietVoidScene {
  const random = seededRandom(STAR_SEED);
  const nebula = nebulaPixels(random);
  const farTile = farTilePixels(random);
  const farTileTwice = [...farTile, ...farTile.map((pixel) => ({ x: pixel.x + FAR_TILE_WIDTH, y: pixel.y }))];
  const midStars = midStarPixels(random);
  const mark = markConstellation();
  return {
    paths: [
      { d: pixelPath(nebula.thin), className: 'quiet-void-nebula quiet-void-nebula-thin' },
      { d: pixelPath(nebula.dense), className: 'quiet-void-nebula quiet-void-nebula-dense' },
      { d: pixelPath(farTileTwice), className: 'quiet-void-drift quiet-void-far' },
      { d: pixelPath(mark.linePixels), className: 'quiet-void-mark-line' },
    ],
    rects: [
      ...midStars.map(twinklingRect),
      ...FLARING_STARS.flatMap(flaringStarRects),
      ...mark.stars.map(twinklingRect),
      ...markCoreRects({ x: MARK_CENTER_X, y: MARK_CENTER_Y }),
      ...shootingStarRects(),
    ],
  };
}
