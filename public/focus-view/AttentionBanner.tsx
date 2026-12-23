import { For, createEffect, flush, onCleanup } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { StatusIcon } from '#shared/state-icons.ts';
import { STATE_ICONS } from '#shared/state-icons.ts';
import { STATES } from '#shared/states.ts';
import { canAnimate } from '../attention-banner.ts';
import type { AttentionCounts, AttentionKind, AttentionTile } from '../attention-core.ts';
import { ATTENTION_TILE_SIZES_PX, attentionSummaryText, fitAttentionTiles, steppedOverRoomPx } from '../attention-core.ts';
import { paintStatusIcon } from '../status-icon.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import {
  animateBannerTileTransition,
  endAllClearLine,
  motionByBanner,
  motionOf,
  pressAttentionBanner,
  sendAttentionTileToRow,
  spawnLeavingTile,
  tetherAttentionTile,
} from './attention-banner-motion.ts';
import type { AttentionBannerHooks } from './attention-banner-motion.ts';

export { pressAttentionBanner, sendAttentionTileToRow, tetherAttentionTile };

const NO_ATTENTION: AttentionCounts = { waitingCount: 0, finishedCount: 0, failedCount: 0 };

const ICON_BY_KIND: Readonly<Record<AttentionKind, StatusIcon>> = {
  failed: STATE_ICONS[STATES.FAILED],
  waiting: STATE_ICONS[STATES.WAITING],
  finished: STATE_ICONS[STATES.COMPLETE],
};

const NEED_WORDS_BY_KIND: Readonly<Record<AttentionKind, string>> = {
  failed: 'failed',
  waiting: 'needs you',
  finished: 'finished',
};

interface AttentionBannerView {
  summaryText: string;
  compactCount: string;
  visibleTiles: readonly AttentionTile[];
  hiddenCount: number;
  allClearLine: string | null;
}

interface MountedBanner {
  chips: HTMLSpanElement;
  view: ReturnType<typeof createSyncedSignal<AttentionBannerView>>;
}

const mountedByBanner = new WeakMap<HTMLElement, MountedBanner>();

function AttentionTileView(props: {
  tile: AttentionTile;
  isHead: boolean;
  onMountTile: (id: string, element: HTMLSpanElement) => void;
  onUnmountTile: (id: string, element: HTMLSpanElement) => void;
  onEnter: (id: string) => void;
  onLeave: () => void;
}): JSX.Element {
  let tileElement!: HTMLSpanElement;
  let iconElement!: HTMLSpanElement;
  createEffect(
    () => ICON_BY_KIND[props.tile.kind],
    (icon) => { paintStatusIcon(iconElement, icon); },
  );
  onCleanup(() => { props.onUnmountTile(props.tile.id, tileElement); });
  return (
    <span
      class="attention-tile"
      role="img"
      data-id={props.tile.id}
      data-kind={props.tile.kind}
      data-head={props.isHead ? '' : undefined}
      aria-label={`${props.tile.name}, ${NEED_WORDS_BY_KIND[props.tile.kind]}`}
      ref={(element) => {
        tileElement = element;
        props.onMountTile(props.tile.id, element);
      }}
      onPointerEnter={() => props.onEnter(props.tile.id)}
      onPointerLeave={() => props.onLeave()}
    >
      <span class="attention-tile-icon" aria-hidden="true" ref={(element) => { iconElement = element; }} />
    </span>
  );
}

function AttentionBannerBody(props: {
  view: AttentionBannerView;
  jumpKeys?: HTMLElement;
  chipsRef: (element: HTMLSpanElement) => void;
  onJump: () => void;
  onMountTile: (id: string, element: HTMLSpanElement) => void;
  onUnmountTile: (id: string, element: HTMLSpanElement) => void;
  onEnterTile: (id: string) => void;
  onLeaveTile: () => void;
}): JSX.Element {
  return (
    <Pressable class="attention-banner-jump-row" onClick={() => props.onJump()}>
      <span class="attention-banner-status" data-compact-count={props.view.compactCount}>
        <span class="attention-banner-chips" ref={props.chipsRef}>
          <For each={props.view.visibleTiles} keyed={(tile) => tile.id}>
            {(tile, index) => (
              <AttentionTileView
                tile={tile()}
                isHead={index() === 0}
                onMountTile={props.onMountTile}
                onUnmountTile={props.onUnmountTile}
                onEnter={props.onEnterTile}
                onLeave={props.onLeaveTile}
              />
            )}
          </For>
          <span
            class="attention-tile-overflow"
            aria-hidden="true"
            hidden={props.view.hiddenCount === 0}
          >
            {`+${props.view.hiddenCount}`}
          </span>
        </span>
        <span class="attention-banner-count">{props.view.summaryText}</span>
        <span class="attention-banner-line" aria-hidden="true">{props.view.allClearLine ?? ''}</span>
      </span>
      {props.jumpKeys}
    </Pressable>
  );
}

function syncBannerTiles(banner: HTMLElement): void {
  const motion = motionOf(banner);
  const mounted = mountedByBanner.get(banner);
  if (!mounted) return;
  const shouldAnimate = canAnimate(banner);
  const visibleTiles = motion.tiles.slice(0, fitAttentionTiles(mounted.chips.clientWidth - steppedOverRoomPx(motion.steppedOverCount), motion.tiles.length));
  const visibleIds = new Set(visibleTiles.map(({ id }) => id));
  const previousIds = new Set(motion.tileById.keys());
  const leftBeforeById = new Map<string, number>();
  if (shouldAnimate) {
    for (const [id, tile] of motion.tileById) leftBeforeById.set(id, tile.getBoundingClientRect().left);
  }
  const departing = [...motion.tileById].filter(([id]) => !visibleIds.has(id));
  const pinnedOffsets = departing.map(([, tile]) => ({ left: tile.offsetLeft, top: tile.offsetTop }));
  departing.forEach(([id, tile], index) => {
    if (shouldAnimate && !motion.flyingIds.has(id)) spawnLeavingTile(mounted.chips, tile, pinnedOffsets[index]);
  });
  const previousHeadId = motion.headId;
  motion.headId = visibleTiles[0]?.id ?? null;
  const headKind = motion.tiles[0]?.kind;
  if (headKind) banner.dataset.headKind = headKind;
  if (!headKind) delete banner.dataset.headKind;
  if (motion.tetheredId && !visibleIds.has(motion.tetheredId)) tetherAttentionTile(banner, null);
  mounted.view.update((previous) => ({
    ...previous,
    visibleTiles,
    hiddenCount: motion.tiles.length - visibleTiles.length + motion.steppedOverCount,
  }));
  flush();
  animateBannerTileTransition(banner, motion, visibleTiles, leftBeforeById, previousIds, previousHeadId);
}

export function buildAttentionBanner(hooks: AttentionBannerHooks, jumpKeys?: HTMLElement): HTMLDivElement {
  const banner = (<div class="attention-banner" role="status" />) as HTMLDivElement;
  banner.style.setProperty('--attention-head-tile-px', `${ATTENTION_TILE_SIZES_PX.headTile}px`);
  banner.style.setProperty('--attention-tile-px', `${ATTENTION_TILE_SIZES_PX.tile}px`);
  banner.style.setProperty('--attention-tile-gap-px', `${ATTENTION_TILE_SIZES_PX.tileGap}px`);
  banner.style.setProperty('--attention-overflow-px', `${ATTENTION_TILE_SIZES_PX.overflowSlot}px`);
  if (jumpKeys) {
    jumpKeys.classList.add('attention-banner-jump');
    jumpKeys.dataset.look = 'raised';
  }
  const view = createSyncedSignal<AttentionBannerView>({
    summaryText: attentionSummaryText(NO_ATTENTION),
    compactCount: '0',
    visibleTiles: [],
    hiddenCount: 0,
    allClearLine: null,
  });
  const tileById = new Map<string, HTMLSpanElement>();
  let chips!: HTMLSpanElement;
  const setAllClearLine = (line: string | null) => {
    banner.toggleAttribute('data-all-clear-line', line !== null);
    if (line !== null) view.update((previous) => ({ ...previous, allClearLine: line }));
  };
  motionByBanner.set(banner, {
    hooks,
    tiles: [],
    steppedOverCount: 0,
    tileById,
    headId: null,
    flyingIds: new Set(),
    tetheredId: null,
    tetheredRow: null,
    lastAllClearLine: null,
    allClearLineTimer: null,
    pressAnimations: [],
    setAllClearLine,
  });
  mountIsland(
    banner,
    () => (
      <AttentionBannerBody
        view={view.read()}
        jumpKeys={jumpKeys}
        chipsRef={(element) => { chips = element; }}
        onJump={() => hooks.onJump()}
        onMountTile={(id, element) => { tileById.set(id, element); }}
        onUnmountTile={(id, element) => { if (tileById.get(id) === element) tileById.delete(id); }}
        onEnterTile={(id) => tetherAttentionTile(banner, id)}
        onLeaveTile={() => tetherAttentionTile(banner, null)}
      />
    ),
    { lifecycleHost: document.documentElement },
  );
  mountedByBanner.set(banner, { chips, view });
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => syncBannerTiles(banner)).observe(chips);
  paintAttentionBanner(banner, NO_ATTENTION, []);
  return banner;
}

export function paintAttentionBanner(banner: HTMLElement, counts: AttentionCounts, tiles: readonly AttentionTile[], steppedOverCount = 0): void {
  const motion = motionOf(banner);
  const mounted = mountedByBanner.get(banner);
  if (!mounted) return;
  motion.tiles = tiles;
  motion.steppedOverCount = steppedOverCount;
  const isJumpable = tiles.length > 0;
  banner.toggleAttribute('data-empty', !isJumpable);
  banner.toggleAttribute('data-jumpable', isJumpable);
  const totalCount = counts.waitingCount + counts.finishedCount + counts.failedCount;
  const hasShortSummary = isJumpable && totalCount === tiles.length && totalCount <= 2 && tiles[0]?.kind === tiles.at(-1)?.kind;
  banner.toggleAttribute('data-short-summary', hasShortSummary);
  if (isJumpable || steppedOverCount > 0) endAllClearLine(motion);
  mounted.view.update((previous) => ({
    ...previous,
    summaryText: attentionSummaryText(counts),
    compactCount: String(totalCount),
  }));
  syncBannerTiles(banner);
}
