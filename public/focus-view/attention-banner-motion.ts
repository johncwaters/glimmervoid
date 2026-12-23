import { EASE_OUT_EXPO, canAnimate, eased, prefersReducedMotion } from '../attention-banner.ts';
import type { AttentionTile } from '../attention-core.ts';
import { playInterfaceSound } from '../interface-sound/interface-sound.ts';

const ALL_CLEAR_LINES = [
  'NI.',
  'THIS QUEUE IS DECEASED',
  'AND NOW, NOTHING AT ALL',
  'TOUCH GRASS, BRIEFLY',
  'GO STRETCH',
  'THE AGENTS ARE COPING',
  'MORALE IS ADEQUATE',
  'REQUIESCAT',
  'STANDARDS ARE BEING MET',
  'THE AGENTS WANT SPACE',
  'NO CAUSE FOR ALARM',
  'KINDLY GO AWAY',
  'THEY COPE WITHOUT YOU',
  'PRESS HARDER, PERHAPS',
  'OH, WELL DONE',
  'THAT DID NOTHING. AGAIN.',
  'WELL. YOU TRIED.',
  'SUBJECT PRESSED BUTTON',
  'THE BUTTON WORKS. YOU?',
  'WE HAVE NO PROBLEMS',
  'THE LAWYERS SAY RELAX',
  'BRING A TOWEL',
];

const ALL_CLEAR_LINE_HOLD_MS = 2500;
const EASE_IN_OUT_FLIGHT = 'cubic-bezier(0.5, 0, 0.2, 1)';
const PRESS_MS = 260;
const TILE_ENTER_MS = 200;
const TILE_LEAVE_MS = 200;
const TILE_SLIDE_MS = 300;
const TILE_SLIDE_STAGGER_MS = 28;
const TILE_PROMOTE_MS = 360;
const TILE_FLY_MS = 420;
const TILE_FADE_MS = 200;
const KEYCAP_TRAVEL_PX = 3;

export interface AttentionBannerHooks {
  onJump: () => void;
  rowFor: (sessionId: string) => HTMLElement | null | undefined;
}

export interface BannerMotion {
  hooks: AttentionBannerHooks;
  tiles: readonly AttentionTile[];
  steppedOverCount: number;
  tileById: Map<string, HTMLSpanElement>;
  headId: string | null;
  flyingIds: Set<string>;
  tetheredId: string | null;
  tetheredRow: HTMLElement | null;
  lastAllClearLine: string | null;
  allClearLineTimer: number | null;
  pressAnimations: Animation[];
  setAllClearLine: (line: string | null) => void;
}

export const motionByBanner = new WeakMap<HTMLElement, BannerMotion>();

export function motionOf(banner: HTMLElement): BannerMotion {
  const motion = motionByBanner.get(banner);
  if (!motion) throw new Error('attention banner was not built by buildAttentionBanner');
  return motion;
}

export function spawnLeavingTile(chips: HTMLElement, tile: HTMLSpanElement, pinnedOffset: { left: number; top: number }): void {
  const leaving = tile.cloneNode(true);
  if (!(leaving instanceof HTMLElement)) return;
  leaving.toggleAttribute('data-leaving', true);
  leaving.style.left = `${pinnedOffset.left}px`;
  leaving.style.top = `${pinnedOffset.top}px`;
  chips.append(leaving);
  const frames = prefersReducedMotion()
    ? [{ opacity: 1 }, { opacity: 0 }]
    : eased([{ transform: 'none', opacity: 1 }, { transform: 'scale(0.6)', opacity: 0 }]);
  const leave = leaving.animate(frames, { duration: TILE_LEAVE_MS, fill: 'forwards' });
  leave.onfinish = () => leaving.remove();
  leave.oncancel = () => leaving.remove();
}

function animateTileEnter(tile: HTMLElement): void {
  const frames = prefersReducedMotion()
    ? [{ opacity: 0 }, { opacity: 1 }]
    : eased([{ transform: 'scale(0.6)', opacity: 0 }, { transform: 'none', opacity: 1 }]);
  tile.animate(frames, { duration: TILE_ENTER_MS });
}

function animateTileSlide(tile: HTMLElement, shiftPx: number, index: number): void {
  if (prefersReducedMotion()) return;
  tile.animate(
    eased([{ transform: `translateX(${shiftPx}px)` }, { transform: 'none' }]),
    { duration: TILE_SLIDE_MS, delay: index * TILE_SLIDE_STAGGER_MS, fill: 'backwards' },
  );
}

function animateTilePromote(tile: HTMLElement, shiftPx: number): void {
  if (prefersReducedMotion()) {
    tile.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: TILE_PROMOTE_MS, easing: EASE_OUT_EXPO });
    return;
  }
  tile.animate(eased([
    { transform: `translateX(${shiftPx}px) scale(0.8)`, filter: 'brightness(1.8)' },
    { transform: 'scale(1.1)', offset: 0.6 },
    { transform: 'none', filter: 'none' },
  ]), { duration: TILE_PROMOTE_MS });
}

export function tetherAttentionTile(banner: HTMLElement, sessionId: string | null): void {
  const motion = motionOf(banner);
  const tile = sessionId ? motion.tileById.get(sessionId) : undefined;
  const nextId = tile && sessionId ? sessionId : null;
  if (nextId === motion.tetheredId) return;
  if (motion.tetheredId) motion.tileById.get(motion.tetheredId)?.toggleAttribute('data-tethered', false);
  motion.tetheredRow?.toggleAttribute('data-tethered', false);
  motion.tetheredRow?.style.removeProperty('--tether');
  motion.tetheredId = nextId;
  motion.tetheredRow = null;
  if (!tile || !nextId) return;
  tile.toggleAttribute('data-tethered', true);
  const row = motion.hooks.rowFor(nextId);
  if (!row) return;
  const tileColor = getComputedStyle(tile).getPropertyValue('--tile').trim();
  if (tileColor) row.style.setProperty('--tether', tileColor);
  row.toggleAttribute('data-tethered', true);
  motion.tetheredRow = row;
}

function visibleRectOf(element: Element | null | undefined) {
  if (!element || element.getClientRects().length === 0) return null;
  return element.getBoundingClientRect();
}

function flightFrames(fromRect: DOMRect, targetRect: DOMRect | null): Keyframe[] {
  if (!targetRect || prefersReducedMotion()) return [{ opacity: 1 }, { opacity: 0 }];
  const shiftXPx = targetRect.left + targetRect.width / 2 - (fromRect.left + fromRect.width / 2);
  const shiftYPx = targetRect.top + targetRect.height / 2 - (fromRect.top + fromRect.height / 2);
  const landingScale = Math.min(1, targetRect.width / fromRect.width);
  return [
    { transform: 'none', opacity: 1 },
    { transform: 'translateY(-5px) scale(1.2)', opacity: 1, offset: 0.25 },
    { transform: `translate(${shiftXPx}px, ${shiftYPx}px) scale(${landingScale})`, opacity: 0.2 },
  ];
}

function flightTiming(targetRect: DOMRect | null): KeyframeAnimationOptions {
  if (!targetRect || prefersReducedMotion()) return { duration: TILE_FADE_MS, fill: 'forwards' };
  return { duration: TILE_FLY_MS, easing: EASE_IN_OUT_FLIGHT, fill: 'forwards' };
}

export function sendAttentionTileToRow(banner: HTMLElement, sessionId: string, onLand: () => void): void {
  const motion = motionOf(banner);
  if (motion.flyingIds.has(sessionId)) return;
  const tile = motion.tileById.get(sessionId);
  if (!tile || !canAnimate(banner)) {
    onLand();
    return;
  }
  tetherAttentionTile(banner, null);
  motion.flyingIds.add(sessionId);
  const row = motion.hooks.rowFor(sessionId);
  const fromRect = tile.getBoundingClientRect();
  const targetRect = visibleRectOf(row?.querySelector('.session-row-glyph') ?? row);
  const ghost = tile.cloneNode(true);
  if (!(ghost instanceof HTMLElement)) {
    motion.flyingIds.delete(sessionId);
    onLand();
    return;
  }
  ghost.classList.add('attention-tile-ghost');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.removeAttribute('aria-label');
  ghost.tabIndex = -1;
  ghost.style.left = `${fromRect.left}px`;
  ghost.style.top = `${fromRect.top}px`;
  ghost.style.width = `${fromRect.width}px`;
  ghost.style.height = `${fromRect.height}px`;
  document.body.append(ghost);
  tile.style.visibility = 'hidden';
  const flight = ghost.animate(flightFrames(fromRect, targetRect), flightTiming(targetRect));
  const land = () => {
    ghost.remove();
    motion.flyingIds.delete(sessionId);
    if (tile.isConnected) tile.style.visibility = '';
    onLand();
  };
  flight.onfinish = land;
  flight.oncancel = land;
}

function pickAllClearLine(previousLine: string | null) {
  const candidates = ALL_CLEAR_LINES.filter((line) => line !== previousLine);
  return candidates[Math.floor(Math.random() * candidates.length)] ?? ALL_CLEAR_LINES[0];
}

export function endAllClearLine(motion: BannerMotion): void {
  if (motion.allClearLineTimer !== null) window.clearTimeout(motion.allClearLineTimer);
  motion.allClearLineTimer = null;
  motion.setAllClearLine(null);
}

function showAllClearLine(motion: BannerMotion): void {
  const line = pickAllClearLine(motion.lastAllClearLine);
  motion.lastAllClearLine = line;
  motion.setAllClearLine(line);
  if (motion.allClearLineTimer !== null) window.clearTimeout(motion.allClearLineTimer);
  motion.allClearLineTimer = window.setTimeout(() => endAllClearLine(motion), ALL_CLEAR_LINE_HOLD_MS);
}

export function pressAttentionBanner(banner: HTMLElement): void {
  const motion = motionOf(banner);
  playInterfaceSound('nextSession');
  if (banner.hasAttribute('data-empty') && motion.steppedOverCount === 0) showAllClearLine(motion);
  for (const animation of motion.pressAnimations) animation.cancel();
  motion.pressAnimations = [];
  if (!canAnimate(banner)) return;
  const pressTiming = { duration: PRESS_MS };
  motion.pressAnimations.push(banner.animate(eased([{ opacity: 0 }, { opacity: 0.07, offset: 0.3 }, { opacity: 0 }]), { ...pressTiming, pseudoElement: '::after' }));
  if (prefersReducedMotion()) return;
  motion.pressAnimations.push(banner.animate(eased([{ transform: 'none' }, { transform: 'scale(0.97) translateY(1px)', offset: 0.3 }, { transform: 'none' }]), pressTiming));
  for (const keycap of banner.querySelectorAll<HTMLElement>('.attention-banner-jump .ui-keycap')) {
    motion.pressAnimations.push(
      keycap.animate(eased([{ transform: 'none' }, { transform: `translateY(${KEYCAP_TRAVEL_PX}px)`, offset: 0.3 }, { transform: 'none' }]), pressTiming),
      keycap.animate(eased([{ transform: 'none' }, { transform: `translateY(-${KEYCAP_TRAVEL_PX}px)`, offset: 0.3 }, { transform: 'none' }]), { ...pressTiming, pseudoElement: '::after' }),
    );
  }
}

export function animateBannerTileTransition(
  banner: HTMLElement,
  motion: BannerMotion,
  visibleTiles: readonly AttentionTile[],
  leftBeforeById: ReadonlyMap<string, number>,
  previousIds: ReadonlySet<string>,
  previousHeadId: string | null,
): void {
  if (!canAnimate(banner)) return;
  visibleTiles.forEach(({ id }, index) => {
    const tile = motion.tileById.get(id);
    if (!tile) return;
    if (!previousIds.has(id)) {
      animateTileEnter(tile);
      return;
    }
    const leftBefore = leftBeforeById.get(id);
    if (leftBefore === undefined) return;
    const shiftPx = leftBefore - tile.getBoundingClientRect().left;
    const isPromoted = id === motion.headId && id !== previousHeadId;
    if (isPromoted) {
      animateTilePromote(tile, shiftPx);
      return;
    }
    if (shiftPx !== 0) animateTileSlide(tile, shiftPx, index);
  });
}
