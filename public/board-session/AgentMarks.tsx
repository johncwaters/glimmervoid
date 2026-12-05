import { For, Show, createEffect, createMemo, createSignal, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { BRAND_MARK_BRACKETS, BRAND_MARK_LIGHT, BRAND_MARK_VIEWBOX } from '#shared/brand-mark.ts';
import { paintStatusIcon } from '../status-icon.ts';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { WireGraph } from '../whiteboard/wire-paths-core.ts';
import { isDimmedMark, placementOf, routeFromKeys, stepMarks } from './agent-marks-core.ts';
import type { AgentRow, MarkPlaces, MarkTrack, ShownMark, ShownTint } from './agent-marks-core.ts';

interface AgentMarksInput {
  roster: readonly AgentRow[];
  tints: readonly ShownTint[];
  places: MarkPlaces;
  wireGraph: WireGraph;
  selectedAgentId: string | null;
}

export interface AgentMarksHandle {
  element: HTMLElement;
  paint(input: AgentMarksInput): void;
}

interface AgentMarksProps {
  marks: readonly ShownMark[];
  tints: readonly ShownTint[];
  roster: readonly AgentRow[];
  selectedAgentId: string | null;
  onSelect: (agentId: string) => void;
}

function AgentMarks(props: AgentMarksProps): JSX.Element {
  const [hoveredAgentId, setHoveredAgentId] = createSignal<string | null>(null);
  const placeAt = (readPlacement: () => { transform: string; width: string; height: string }) => {
    let placedNode: HTMLElement | null = null;
    createEffect(readPlacement, (placement) => {
      if (placedNode === null) return;
      placedNode.style.transform = placement.transform;
      placedNode.style.width = placement.width;
      placedNode.style.height = placement.height;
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
  const dimmedOf = createMemo(() => isDimmedMark(props.roster, hoveredAgentId()));
  return (
    <>
      <div class="bs-mark-tints" aria-hidden="true">
        <For each={props.tints} keyed={false}>
          {(tint) => <span class="bs-mark-tint" data-tier={tint().tier} data-waiting={tint().isWaiting ? '' : undefined} ref={placeAt(() => placementOf(tint().rect))} />}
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
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let tracks = new Map<string, MarkTrack>();
  let latestInput: AgentMarksInput | null = null;
  let frameRequestId: number | null = null;
  mountIsland(element, () => <AgentMarks marks={marks.read()} tints={tints.read()} roster={roster.read()} selectedAgentId={selectedAgentId.read()} onSelect={onSelect} />, { lifecycleHost: document.documentElement });

  const step = () => {
    frameRequestId = null;
    if (latestInput === null) return;
    const stepped = stepMarks(tracks, latestInput.roster, latestInput.places, routeFromKeys(latestInput.wireGraph), performance.now(), reducedMotion.matches);
    tracks = stepped.tracks;
    marks.update(stepped.marks);
    flush();
    if (stepped.isMoving) frameRequestId = requestAnimationFrame(step);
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
