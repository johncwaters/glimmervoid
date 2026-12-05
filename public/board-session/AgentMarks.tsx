import { For, Show, createEffect, createMemo, createSignal, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { BRAND_MARK_BRACKETS, BRAND_MARK_LIGHT, BRAND_MARK_VIEWBOX } from '#shared/brand-mark.ts';
import { paintStatusIcon } from '../status-icon.ts';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { WireGraph } from '../whiteboard/wire-paths-core.ts';
import { NO_PULSES, isDimmedMark, placementOf, routeFromKeys, stepMarks, stepPulses } from './agent-marks-core.ts';
import type { AgentRow, MarkPlaces, MarkTrack, MessageSender, PulseState, ShownMark, ShownPulse, ShownTint } from './agent-marks-core.ts';

interface AgentMarksInput {
  roster: readonly AgentRow[];
  tints: readonly ShownTint[];
  places: MarkPlaces;
  wireGraph: WireGraph;
  selectedAgentId: string | null;
  messageSenders: readonly MessageSender[];
}

export interface AgentMarksHandle {
  element: HTMLElement;
  paint(input: AgentMarksInput): void;
}

interface AgentMarksProps {
  marks: readonly ShownMark[];
  tints: readonly ShownTint[];
  roster: readonly AgentRow[];
  pulses: readonly ShownPulse[];
  pingedAgentIds: ReadonlySet<string>;
  selectedAgentId: string | null;
  onSelect: (agentId: string) => void;
}

type PlacedStyle = Partial<Record<'transform' | 'width' | 'height' | 'opacity', string>>;

function AgentMarks(props: AgentMarksProps): JSX.Element {
  const [hoveredAgentId, setHoveredAgentId] = createSignal<string | null>(null);
  const placeAt = (readPlacement: () => PlacedStyle) => {
    let placedNode: HTMLElement | null = null;
    createEffect(readPlacement, (placement) => {
      if (placedNode === null) return;
      Object.assign(placedNode.style, placement);
    });
    return (node: HTMLElement) => { placedNode = node; };
  };
  const paintIconOf = (readIcon: () => ShownMark['icon']) => {
    let chipNode: HTMLElement | null = null;
    createEffect(readIcon, (icon) => {
      if (chipNode !== null) paintStatusIcon(chipNode, icon);
    });
    return (chip: HTMLElement) => { chipNode = chip; };
  };
  const dimmedOf = createMemo(() => isDimmedMark(props.roster, hoveredAgentId(), props.selectedAgentId));
  return (
    <>
      <div class="bs-mark-tints" aria-hidden="true">
        <For each={props.tints} keyed={false}>
          {(tint) => <span class="bs-mark-tint" data-tier={tint().tier} data-waiting={tint().isWaiting ? '' : undefined} ref={placeAt(() => placementOf(tint().rect))} />}
        </For>
      </div>
      <div class="bs-pulses" aria-hidden="true">
        <For each={props.pulses} keyed={(pulse) => pulse.key}>
          {(pulse) => (
            <span class="bs-pulse" ref={placeAt(() => ({ opacity: `${pulse().opacity}` }))}>
              <For each={pulse().segments} keyed={false}>{(segment) => <span class="bs-pulse-segment" ref={placeAt(() => segment())} />}</For>
              <span class="bs-pulse-head" ref={placeAt(() => ({ transform: pulse().headTransform }))} />
            </span>
          )}
        </For>
      </div>
      <div class="bs-marks">
        <For each={props.marks} keyed={(mark) => mark.agentId}>
          {(mark) => (
            <Pressable
              class="bs-mark"
              data-agent-id={mark().agentId}
              data-kind={mark().kind}
              data-state={mark().state}
              data-phase={mark().phase}
              data-box-id={mark().boxId ?? undefined}
              data-dimmed={dimmedOf()(mark().agentId) ? '' : undefined}
              data-pinged={props.pingedAgentIds.has(mark().agentId) ? '' : undefined}
              data-selected={props.selectedAgentId === mark().agentId ? '' : undefined}
              aria-label={mark().name}
              aria-pressed={props.selectedAgentId === mark().agentId ? 'true' : 'false'}
              ref={placeAt(() => placementOf(mark().point))}
              onPointerEnter={() => setHoveredAgentId(mark().agentId)}
              onPointerLeave={() => setHoveredAgentId(null)}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => props.onSelect(mark().agentId)}
            >
              <Show
                when={mark().kind === 'orchestrator'}
                fallback={<span class="bs-mark-chip" ref={paintIconOf(() => mark().icon)} />}
              >
                <svg class="bs-mark-brand" viewBox={BRAND_MARK_VIEWBOX} aria-hidden="true">
                  <For each={[mark().pipStates.length]}>
                    {() => (
                      <g class="bs-mark-dial">
                        <For each={BRAND_MARK_BRACKETS}>{(bracket) => <path class="bs-mark-bracket" data-side={bracket.side} d={bracket.d} />}</For>
                      </g>
                    )}
                  </For>
                  <path class="bs-mark-light" d={BRAND_MARK_LIGHT} />
                </svg>
              </Show>
              <span class="bs-mark-pips" aria-hidden="true">
                <For each={mark().pipStates} keyed={false}>{(pipState) => <span class="bs-mark-pip" data-state={pipState()} />}</For>
              </span>
              <span class="bs-mark-name" aria-hidden="true">{mark().name}</span>
            </Pressable>
          )}
        </For>
      </div>
    </>
  );
}

export function createAgentMarks(onSelect: (agentId: string) => void): AgentMarksHandle {
  const element = (<div class="bs-agent-marks" />) as HTMLElement;
  const marks = createSyncedSignal<readonly ShownMark[]>([]);
  const tints = createSyncedSignal<readonly ShownTint[]>([]);
  const roster = createSyncedSignal<readonly AgentRow[]>([]);
  const selectedAgentId = createSyncedSignal<string | null>(null);
  const pulses = createSyncedSignal<readonly ShownPulse[]>([]);
  const pingedAgentIds = createSyncedSignal<ReadonlySet<string>>(new Set());
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let tracks = new Map<string, MarkTrack>();
  let pulseState: PulseState = NO_PULSES;
  let latestInput: AgentMarksInput | null = null;
  let frameRequestId: number | null = null;
  mountIsland(element, () => <AgentMarks marks={marks.read()} tints={tints.read()} roster={roster.read()} pulses={pulses.read()} pingedAgentIds={pingedAgentIds.read()} selectedAgentId={selectedAgentId.read()} onSelect={onSelect} />, { lifecycleHost: document.documentElement });

  const step = () => {
    frameRequestId = null;
    if (latestInput === null) return;
    const nowMs = performance.now();
    const routeFrom = routeFromKeys(latestInput.wireGraph);
    const stepped = stepMarks(tracks, latestInput.roster, latestInput.places, routeFrom, nowMs, reducedMotion.matches);
    const pulsed = stepPulses(pulseState, latestInput.messageSenders, stepped.tracks, stepped.marks, routeFrom, { nowMs, isReducedMotion: reducedMotion.matches });
    tracks = stepped.tracks;
    pulseState = pulsed.state;
    marks.update(stepped.marks);
    pulses.update(pulsed.pulses);
    pingedAgentIds.update(pulsed.pingedAgentIds);
    flush();
    if (stepped.isMoving || pulsed.isAnimating) frameRequestId = requestAnimationFrame(step);
  };

  return {
    element,
    paint: (input) => {
      latestInput = input;
      roster.update(input.roster);
      selectedAgentId.update(input.selectedAgentId);
      tints.update(input.tints);
      if (frameRequestId !== null) cancelAnimationFrame(frameRequestId);
      step();
    },
  };
}
