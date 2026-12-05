const MIN_ART_PIXEL_SCALE = 3;
const WORLD_WIDTH = 640;
const WORLD_HEIGHT = 360;
const STAR_SEED = 42;
const STAR_ATTEMPTS = 1350;
const FAR_STAR_COUNT = 210;
const NEBULA_SEED_CLOUD = 7;
const NEBULA_SEED_DUST = 11;
const NEBULA_CENTER_X = 410;
const NEBULA_CENTER_Y = 110;
const NEBULA_RADIUS_X = 200;
const NEBULA_RADIUS_Y = 56;
const NEBULA_TILT = 0.35;
const NEBULA_STEPS = [0.22, 0.36, 0.5, 0.64, 0.8];
const NEBULA_MIX = [0.07, 0.11, 0.16, 0.22, 0.32];
const DITHER_START = 0.7;
const BAYER_4X4 = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
const DRIFT_MS_PER_PIXEL = 1000;
const DIM_TWINKLE_MS = 9000;
const TWINKLE_MS_BY_TINT: Record<StarTint, number> = { white: 7000, cool: 6000, warm: 8000 };
const FLARE_MS = 11000;
const FLARE_WINDOW = [0.85, 0.94] as const;
const MARK_TWINKLE_MS = 8000;
const MARK_STAR_REACH = 5;
const MARK_VIEW_POSITION = { x: 0.3, y: 0.68 };
const MOON_VIEW_POSITION = { x: 0.17, y: 0.22 };
const MOON_RADIUS = 8;
const MOON_SHADOW_SHIFT = { x: 3.4, y: -1.2 };
const MOON_CLEARANCE = 4;
const BREATHE_MS = 9000;
const SHOOTING_STAR_MS = 30000;
const SHOOTING_STAR_START_PHASE = 0.95;
const SHOOTING_STAR_TRAIL_LENGTH = 9;
const SHOOTING_STAR_TRAVEL = { x: -48, y: 24 };
const SHOOTING_STAR_VIEW_POSITION = { x: 0.72, y: 0.18 };
const IDLE_FRAME_MS = 1000;
const SHOOTING_FRAME_MS = 66;
const COOL_TINT: Rgb = [0x8e, 0xa2, 0xff];
const WARM_TINT: Rgb = [0xff, 0xb0, 0x70];

type Rgb = readonly [number, number, number];
type StarTint = 'cool' | 'white' | 'warm';
type Pixel = { x: number; y: number };

interface Star extends Pixel {
  kind: 'dim' | 'twinkle' | 'plus' | 'flare';
  tint: StarTint;
  phaseMs: number;
}

interface QuietVoidWorld {
  bands: Int8Array;
  stars: Star[];
  farStars: Pixel[];
}

export interface ThemeTokens {
  bg: string;
  textMuted: string;
  textHead: string;
  accent: string;
  accentDim: string;
}

export type QuietVoidMessage =
  | { kind: 'start'; canvas: OffscreenCanvas; tokens: ThemeTokens; isMotionReduced: boolean }
  | { kind: 'theme'; tokens: ThemeTokens }
  | { kind: 'resize'; width: number; height: number }
  | { kind: 'run'; isRunning: boolean };

interface QuietVoidPalette {
  bg: number;
  faint: number;
  dim: number;
  mid: number;
  tints: Record<StarTint, number>;
  moonLight: number;
  moonLimb: number;
  earthshine: number;
  moonHalo: number;
  nebula: number[];
  core: Rgb;
  coreGlow: Rgb;
  bgRgb: Rgb;
}

interface QuietVoidView {
  width: number;
  height: number;
  pixels: Uint32Array<ArrayBuffer>;
  base: Uint32Array;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function latticeValue(column: number, row: number, seed: number): number {
  let hashed = (Math.imul(column, 374761393) + Math.imul(row, 668265263) + Math.imul(seed, 2147483647)) >>> 0;
  hashed = Math.imul(hashed ^ (hashed >>> 13), 1274126177) >>> 0;
  return ((hashed ^ (hashed >>> 16)) >>> 0) / 4294967296;
}

function smoothstep(fraction: number): number {
  return fraction * fraction * (3 - 2 * fraction);
}

function valueNoise(sampleX: number, sampleY: number, seed: number): number {
  const column = Math.floor(sampleX);
  const row = Math.floor(sampleY);
  const blendX = smoothstep(sampleX - column);
  const blendY = smoothstep(sampleY - row);
  const topLeft = latticeValue(column, row, seed);
  const topRight = latticeValue(column + 1, row, seed);
  const bottomLeft = latticeValue(column, row + 1, seed);
  const bottomRight = latticeValue(column + 1, row + 1, seed);
  return topLeft + (topRight - topLeft) * blendX + (bottomLeft - topLeft) * blendY + (topLeft - topRight - bottomLeft + bottomRight) * blendX * blendY;
}

function fractalNoise(sampleX: number, sampleY: number, seed: number): number {
  let total = 0;
  let amplitude = 0.5;
  let frequency = 1;
  for (let octave = 0; octave < 5; octave += 1) {
    total += amplitude * valueNoise(sampleX * frequency, sampleY * frequency, seed + octave);
    amplitude *= 0.5;
    frequency *= 2;
  }
  return total;
}

function nebulaDensity(column: number, row: number): number {
  const alongBand = (column - NEBULA_CENTER_X) / NEBULA_RADIUS_X;
  const acrossBand = (row - NEBULA_CENTER_Y - (column - NEBULA_CENTER_X) * NEBULA_TILT) / NEBULA_RADIUS_Y;
  const bandFalloff = Math.exp(-(alongBand * alongBand + acrossBand * acrossBand));
  if (bandFalloff < 0.02) return 0;
  const cloud = fractalNoise(column / 36, row / 36, NEBULA_SEED_CLOUD);
  const dust = fractalNoise(column / 20 + 40, row / 20, NEBULA_SEED_DUST);
  return Math.max(0, bandFalloff ** 0.7 * (cloud * 1.5 - 0.2) - Math.max(0, dust - 0.55) * 1.6 * bandFalloff);
}

function nebulaBandAt(column: number, row: number, density: number): number {
  const band = NEBULA_STEPS.findLastIndex((step) => density >= step);
  const nextStep = NEBULA_STEPS[band + 1];
  if (nextStep === undefined) return band;
  const lowerStep = NEBULA_STEPS[band] ?? 0.08;
  const progress = (density - lowerStep) / (nextStep - lowerStep);
  if (progress <= DITHER_START) return band;
  const ditherThreshold = (BAYER_4X4[row % 4]?.[column % 4] ?? 0) / 16;
  return ditherThreshold < ((progress - DITHER_START) / (1 - DITHER_START)) * 0.5 ? band + 1 : band;
}

function tintOf(random: () => number): StarTint {
  const roll = random();
  if (roll < 0.2) return 'warm';
  if (roll < 0.55) return 'cool';
  return 'white';
}

function starKindOf(sizeRoll: number): Star['kind'] {
  if (sizeRoll < 0.72) return 'dim';
  if (sizeRoll < 0.93) return 'twinkle';
  if (sizeRoll < 0.985) return 'plus';
  return 'flare';
}

export function buildQuietVoidWorld(): QuietVoidWorld {
  const bands = new Int8Array(WORLD_WIDTH * WORLD_HEIGHT);
  const densities = new Float32Array(WORLD_WIDTH * WORLD_HEIGHT);
  for (let row = 0; row < WORLD_HEIGHT; row += 1) {
    for (let column = 0; column < WORLD_WIDTH; column += 1) {
      const density = nebulaDensity(column, row);
      densities[row * WORLD_WIDTH + column] = density;
      bands[row * WORLD_WIDTH + column] = nebulaBandAt(column, row, density);
    }
  }
  const random = seededRandom(STAR_SEED);
  const farStars = Array.from({ length: FAR_STAR_COUNT }, () => ({ x: Math.floor(random() * WORLD_WIDTH), y: Math.floor(random() * WORLD_HEIGHT) }));
  const stars: Star[] = [];
  for (let attempt = 0; attempt < STAR_ATTEMPTS; attempt += 1) {
    const position = { x: Math.floor(random() * WORLD_WIDTH), y: Math.floor(random() * WORLD_HEIGHT) };
    if (random() > 0.18 + (densities[position.y * WORLD_WIDTH + position.x] ?? 0) * 1.6) continue;
    const kind = starKindOf(random());
    stars.push({ ...position, kind, tint: tintOf(random), phaseMs: Math.floor(random() * 11) * IDLE_FRAME_MS });
  }
  return { bands, stars, farStars };
}

function parseHexColor(hex: string, fallback: Rgb): Rgb {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!match) return fallback;
  return [Number.parseInt(match[1] as string, 16), Number.parseInt(match[2] as string, 16), Number.parseInt(match[3] as string, 16)];
}

function mixChannel(from: number, to: number, amountOfTo: number): number {
  return Math.round(from + (to - from) * amountOfTo);
}

function mixRgb(from: Rgb, to: Rgb, amountOfTo: number): Rgb {
  return [mixChannel(from[0], to[0], amountOfTo), mixChannel(from[1], to[1], amountOfTo), mixChannel(from[2], to[2], amountOfTo)];
}

function packRgb(color: Rgb): number {
  return ((255 << 24) | (color[2] << 16) | (color[1] << 8) | color[0]) >>> 0;
}

export function quietVoidPalette(tokens: ThemeTokens): QuietVoidPalette {
  const bg = parseHexColor(tokens.bg, [0x0f, 0x0d, 0x15]);
  const textMuted = parseHexColor(tokens.textMuted, [0x9e, 0x97, 0xaf]);
  const textHead = parseHexColor(tokens.textHead, [0xf1, 0xed, 0xf8]);
  const accent = parseHexColor(tokens.accent, [0xa8, 0x75, 0xf0]);
  const accentDim = parseHexColor(tokens.accentDim, [0x7a, 0x4a, 0xba]);
  return {
    bg: packRgb(bg),
    faint: packRgb(mixRgb(bg, textMuted, 0.22)),
    dim: packRgb(mixRgb(bg, textMuted, 0.4)),
    mid: packRgb(mixRgb(bg, textMuted, 0.75)),
    tints: { white: packRgb(textHead), cool: packRgb(mixRgb(textHead, COOL_TINT, 0.25)), warm: packRgb(mixRgb(textHead, WARM_TINT, 0.3)) },
    nebula: NEBULA_MIX.map((amount) => packRgb(mixRgb(bg, accentDim, amount))),
    core: accent,
    coreGlow: mixRgb(bg, accentDim, 0.45),
    bgRgb: bg,
    moonLight: packRgb(mixRgb(bg, mixRgb(textHead, WARM_TINT, 0.15), 0.82)),
    moonLimb: packRgb(mixRgb(bg, textHead, 0.42)),
    earthshine: packRgb(mixRgb(bg, textMuted, 0.045)),
    moonHalo: packRgb(mixRgb(bg, textMuted, 0.1)),
  };
}

export function viewSizeFor(cssWidth: number, cssHeight: number): { width: number; height: number; pixelScale: number } {
  const pixelScale = Math.max(MIN_ART_PIXEL_SCALE, Math.ceil(cssWidth / WORLD_WIDTH), Math.ceil(cssHeight / WORLD_HEIGHT));
  return {
    width: Math.max(1, Math.min(WORLD_WIDTH, Math.ceil(cssWidth / pixelScale) + 1)),
    height: Math.max(1, Math.min(WORLD_HEIGHT, Math.ceil(cssHeight / pixelScale) + 1)),
    pixelScale,
  };
}

function worldOrigin(view: { width: number; height: number }): Pixel {
  return { x: Math.floor((WORLD_WIDTH - view.width) / 2), y: Math.floor((WORLD_HEIGHT - view.height) / 2) };
}

function setPixel(view: QuietVoidView, target: Uint32Array, position: Pixel, color: number) {
  if (position.x < 0 || position.y < 0 || position.x >= view.width || position.y >= view.height) return;
  target[position.y * view.width + position.x] = color;
}

function plusArms(center: Pixel, reach: number): Pixel[] {
  return [
    { x: center.x - reach, y: center.y },
    { x: center.x + reach, y: center.y },
    { x: center.x, y: center.y - reach },
    { x: center.x, y: center.y + reach },
  ];
}

function moonCenterOf(view: { width: number; height: number }): Pixel {
  return { x: Math.round(view.width * MOON_VIEW_POSITION.x), y: Math.round(view.height * MOON_VIEW_POSITION.y) };
}

function isNearMoon(view: { width: number; height: number }, position: Pixel): boolean {
  const moonCenter = moonCenterOf(view);
  return Math.hypot(position.x - moonCenter.x, position.y - moonCenter.y) < MOON_RADIUS + MOON_CLEARANCE;
}

function moonToneAt(palette: QuietVoidPalette, offset: Pixel): number | null {
  const distanceFromCenter = Math.hypot(offset.x + 0.5, offset.y + 0.5);
  if (distanceFromCenter > MOON_RADIUS + 1.6) return null;
  if (distanceFromCenter > MOON_RADIUS) {
    const ditherThreshold = (BAYER_4X4[(offset.y + 64) % 4]?.[(offset.x + 64) % 4] ?? 0) / 16;
    return offset.x < 0 && ditherThreshold < 0.4 ? palette.moonHalo : null;
  }
  const distanceOutsideShadow = Math.hypot(offset.x + 0.5 - MOON_SHADOW_SHIFT.x, offset.y + 0.5 - MOON_SHADOW_SHIFT.y) - MOON_RADIUS;
  if (distanceOutsideShadow <= 0) return palette.earthshine;
  return distanceOutsideShadow > 1.2 ? palette.moonLight : palette.moonLimb;
}

function paintMoon(view: QuietVoidView, palette: QuietVoidPalette) {
  const moonCenter = moonCenterOf(view);
  const reach = MOON_RADIUS + 2;
  for (let offsetY = -reach; offsetY <= reach; offsetY += 1) {
    for (let offsetX = -reach; offsetX <= reach; offsetX += 1) {
      const tone = moonToneAt(palette, { x: offsetX, y: offsetY });
      if (tone !== null) setPixel(view, view.base, { x: moonCenter.x + offsetX, y: moonCenter.y + offsetY }, tone);
    }
  }
}

export function paintQuietVoidBase(world: QuietVoidWorld, palette: QuietVoidPalette, width: number, height: number): QuietVoidView {
  const view: QuietVoidView = { width, height, pixels: new Uint32Array(width * height), base: new Uint32Array(width * height) };
  const origin = worldOrigin(view);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const band = world.bands[(row + origin.y) * WORLD_WIDTH + column + origin.x] ?? -1;
      view.base[row * width + column] = band >= 0 ? (palette.nebula[band] ?? palette.bg) : palette.bg;
    }
  }
  for (const star of world.stars) {
    if (star.kind !== 'plus' && star.kind !== 'flare') continue;
    const center = { x: star.x - origin.x, y: star.y - origin.y };
    if (isNearMoon(view, center)) continue;
    const isFlare = star.kind === 'flare';
    setPixel(view, view.base, center, isFlare ? palette.tints.white : palette.tints[star.tint]);
    for (const arm of plusArms(center, 1)) setPixel(view, view.base, arm, isFlare ? palette.tints[star.tint] : palette.dim);
  }
  paintMoon(view, palette);
  return view;
}

function cyclePhase(timeMs: number, periodMs: number, offsetMs: number): number {
  return ((timeMs + offsetMs) % periodMs) / periodMs;
}

function blendPacked(under: number, over: Rgb, amountOfOver: number): number {
  const underRgb: Rgb = [under & 255, (under >>> 8) & 255, (under >>> 16) & 255];
  return packRgb(mixRgb(underRgb, over, amountOfOver));
}

function unpack(color: number): Rgb {
  return [color & 255, (color >>> 8) & 255, (color >>> 16) & 255];
}

function paintStars(view: QuietVoidView, world: QuietVoidWorld, palette: QuietVoidPalette, timeMs: number) {
  const origin = worldOrigin(view);
  for (const star of world.stars) {
    const position = { x: star.x - origin.x, y: star.y - origin.y };
    if (isNearMoon(view, position)) continue;
    if (star.kind === 'dim') {
      setPixel(view, view.pixels, position, cyclePhase(timeMs, DIM_TWINKLE_MS, star.phaseMs) < 0.5 ? palette.dim : palette.faint);
      continue;
    }
    if (star.kind === 'twinkle') {
      setPixel(view, view.pixels, position, cyclePhase(timeMs, TWINKLE_MS_BY_TINT[star.tint], star.phaseMs) < 0.5 ? palette.mid : palette.tints[star.tint]);
      continue;
    }
    if (star.kind !== 'flare') continue;
    const flarePhase = cyclePhase(timeMs, FLARE_MS, star.phaseMs);
    if (flarePhase < FLARE_WINDOW[0] || flarePhase >= FLARE_WINDOW[1]) continue;
    for (const arm of plusArms(position, 2)) setPixel(view, view.pixels, arm, palette.mid);
    for (const arm of plusArms(position, 3)) setPixel(view, view.pixels, arm, palette.dim);
  }
}

function paintFarField(view: QuietVoidView, world: QuietVoidWorld, palette: QuietVoidPalette, timeMs: number) {
  const origin = worldOrigin(view);
  const driftPixels = Math.floor(timeMs / DRIFT_MS_PER_PIXEL) % WORLD_WIDTH;
  for (const star of world.farStars) {
    const worldX = (star.x - driftPixels + WORLD_WIDTH) % WORLD_WIDTH;
    const position = { x: worldX - origin.x, y: star.y - origin.y };
    if (position.x < 0 || position.y < 0 || position.x >= view.width || position.y >= view.height) continue;
    if (view.pixels[position.y * view.width + position.x] !== palette.bg || isNearMoon(view, position)) continue;
    view.pixels[position.y * view.width + position.x] = palette.faint;
  }
}

function paintMark(view: QuietVoidView, palette: QuietVoidPalette, timeMs: number) {
  const center = { x: Math.round(view.width * MARK_VIEW_POSITION.x), y: Math.round(view.height * MARK_VIEW_POSITION.y) };
  const starColor = cyclePhase(timeMs, MARK_TWINKLE_MS, 0) < 0.5 ? palette.dim : palette.mid;
  for (const arm of plusArms(center, MARK_STAR_REACH)) setPixel(view, view.pixels, arm, starColor);
  const breath = 0.55 + 0.45 * (0.5 - 0.5 * Math.cos(cyclePhase(timeMs, BREATHE_MS, 0) * Math.PI * 2));
  setPixel(view, view.pixels, center, packRgb(mixRgb(palette.bgRgb, palette.core, breath)));
  for (const arm of plusArms(center, 1)) setPixel(view, view.pixels, arm, packRgb(mixRgb(palette.bgRgb, palette.coreGlow, breath)));
}

function shootingStarProgress(timeMs: number): number | null {
  const phase = cyclePhase(timeMs, SHOOTING_STAR_MS, 0);
  if (phase < SHOOTING_STAR_START_PHASE) return null;
  return (phase - SHOOTING_STAR_START_PHASE) / (1 - SHOOTING_STAR_START_PHASE);
}

function paintShootingStar(view: QuietVoidView, palette: QuietVoidPalette, timeMs: number) {
  const progress = shootingStarProgress(timeMs);
  if (progress === null) return;
  const head = {
    x: Math.round(view.width * SHOOTING_STAR_VIEW_POSITION.x + SHOOTING_STAR_TRAVEL.x * progress),
    y: Math.round(view.height * SHOOTING_STAR_VIEW_POSITION.y + SHOOTING_STAR_TRAVEL.y * progress),
  };
  const fade = 1 - progress;
  for (let trailIndex = 0; trailIndex < SHOOTING_STAR_TRAIL_LENGTH; trailIndex += 1) {
    const position = { x: head.x + trailIndex, y: head.y - Math.floor(trailIndex / 2) };
    if (position.x < 0 || position.y < 0 || position.x >= view.width || position.y >= view.height) continue;
    const tone = trailIndex === 0 ? palette.tints.white : trailIndex < 3 ? palette.tints.cool : palette.dim;
    const index = position.y * view.width + position.x;
    view.pixels[index] = blendPacked(view.pixels[index] ?? palette.bg, unpack(tone), fade);
  }
}

export function paintQuietVoidFrame(view: QuietVoidView, world: QuietVoidWorld, palette: QuietVoidPalette, timeMs: number) {
  view.pixels.set(view.base);
  paintFarField(view, world, palette, timeMs);
  paintStars(view, world, palette, timeMs);
  paintMark(view, palette, timeMs);
  paintShootingStar(view, palette, timeMs);
}

export function nextFrameDelayMs(timeMs: number): number {
  const msUntilShootingStar = (SHOOTING_STAR_START_PHASE - cyclePhase(timeMs, SHOOTING_STAR_MS, 0)) * SHOOTING_STAR_MS;
  if (shootingStarProgress(timeMs) !== null) return SHOOTING_FRAME_MS;
  const msUntilNextBeat = IDLE_FRAME_MS - (timeMs % IDLE_FRAME_MS);
  return Math.max(1, Math.min(msUntilNextBeat, msUntilShootingStar));
}
