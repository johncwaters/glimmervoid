import { For, createEffect, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { Board } from '#shared/contracts/whiteboard.ts';
import type { Rect } from '#shared/whiteboard-layout-core.ts';
import { paintAgentMark } from '../session-card/agent-mark.ts';
import { mountIsland } from '../ui/island.ts';
import { Pressable } from '../ui/Pressable.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { PresenceMarks, ShownGlow, ShownRepoAgent } from './presence-core.ts';
import { glowsKeyOf, repoAgentsKeyOf, shownBoundsOfBoard, shownGlowsOf, shownRepoAgentsOf } from './presence-core.ts';

export interface PresenceLayerHandle {
  element: HTMLElement;
  paint(marks: PresenceMarks, board: Board | null): void;
}

interface PresenceLayerProps {
  glows: readonly ShownGlow[];
  repoAgents: readonly ShownRepoAgent[];
  pickRepoAgent: (repoKey: string) => void;
}

function placedAt(readRect: () => Rect): (node: HTMLElement) => void {
  let placedNode: HTMLElement | undefined;
  createEffect(readRect, (rect) => {
    if (!placedNode) return;
    placedNode.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
    placedNode.style.width = `${rect.width}px`;
    placedNode.style.height = `${rect.height}px`;
  });
  return (node) => {
    placedNode = node;
  };
}

function PresenceLayer(props: PresenceLayerProps): JSX.Element {
  return (
    <>
      <div class="bs-presence-glows" aria-hidden="true">
        <For each={props.glows} keyed={false}>
          {(glow) => <span class="bs-presence-glow" data-tier={glow().tier} ref={placedAt(() => glow().rect)} />}
        </For>
      </div>
      <div class="bs-presence-repo-agents">
        <For each={props.repoAgents} keyed={false}>
          {(shown) => {
            let face: HTMLElement | undefined;
            createEffect(
              () => shown().mark.agentId,
              (agentId) => {
                if (face) paintAgentMark(face, agentId, agentId);
              },
            );
            return (
              <Pressable
                class="bs-repo-agent"
                data-repo-key={shown().mark.repoKey}
                aria-label={`Branch agent of ${shown().mark.repoName}`}
                ref={placedAt(() => shown().rect)}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => props.pickRepoAgent(shown().mark.repoKey)}
              >
                <span class="bs-repo-agent-face" ref={(element) => { face = element; }} />
              </Pressable>
            );
          }}
        </For>
      </div>
    </>
  );
}

export function createPresenceLayer(boundsOf: (boxId: string) => Rect | null, pickRepoAgent: (repoKey: string) => void): PresenceLayerHandle {
  const element = (<div class="bs-presence" />) as HTMLElement;
  const glows = createSyncedSignal<readonly ShownGlow[]>([]);
  const repoAgents = createSyncedSignal<readonly ShownRepoAgent[]>([]);
  let paintedGlowsKey: string | null = null;
  let paintedRepoAgentsKey: string | null = null;
  mountIsland(element, () => <PresenceLayer glows={glows.read()} repoAgents={repoAgents.read()} pickRepoAgent={pickRepoAgent} />, { lifecycleHost: document.documentElement });

  return {
    element,
    paint: (marks, board) => {
      const shownBoundsOf = shownBoundsOfBoard(board, boundsOf);
      const shownRepoAgents = shownRepoAgentsOf(marks.repoAgents, shownBoundsOf);
      const shownGlows = shownGlowsOf(marks.glows, shownBoundsOf);
      const repoAgentsKey = repoAgentsKeyOf(shownRepoAgents);
      const glowsKey = glowsKeyOf(shownGlows);
      if (repoAgentsKey === paintedRepoAgentsKey && glowsKey === paintedGlowsKey) return;
      paintedRepoAgentsKey = repoAgentsKey;
      paintedGlowsKey = glowsKey;
      repoAgents.update(shownRepoAgents);
      glows.update(shownGlows);
      flush();
    },
  };
}
