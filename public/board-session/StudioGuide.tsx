import { For, createEffect, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import studioGuideAction from '../state/actions/studio-guide.ts';
import studioCollection from '../state/collections/studio.ts';
import { watchCollection } from '../state/define-collection.ts';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { StudioGuideStep } from '#shared/contracts/studio-guide.ts';
import type { StudioGuideShape, StudioMapState } from './studio-guide-core.ts';
import { CORNER_TITLE_TEXT, GUIDE_STEPS, STEP_TEXT_BY_STEP, WELCOME_LEAD_TEXT, isWelcomeShown, studioGuideShape } from './studio-guide-core.ts';

export interface StudioGuideHandle {
  element: HTMLElement;
  show(mapState: StudioMapState, repoLabel: string): void;
  markDone(step: StudioGuideStep): Promise<void>;
  isShowingWelcome(): boolean;
}

function StudioGuide(props: { shape: StudioGuideShape }): JSX.Element {
  return (
    <>
      <p class="bs-guide-title">{props.shape.title}</p>
      <p class="bs-guide-lead" hidden={!props.shape.isWelcome}>{WELCOME_LEAD_TEXT}</p>
      <ol class="bs-guide-steps">
        <For each={GUIDE_STEPS}>
          {(step, index) => (
            <li class="bs-guide-step" data-done={props.shape.doneSteps.has(step) ? '' : undefined}>
              <span class="bs-guide-step-mark">{String(index() + 1)}</span>
              <span class="bs-guide-step-text">{STEP_TEXT_BY_STEP[step]}</span>
            </li>
          )}
        </For>
      </ol>
      <p class="bs-guide-map" role="status" hidden={!props.shape.isWelcome} data-failed={String(props.shape.isMapFailed)}>{props.shape.mapText}</p>
    </>
  );
}

export function createStudioGuide(): StudioGuideHandle {
  const element = (<aside class="bs-guide" aria-label={CORNER_TITLE_TEXT} hidden />) as HTMLElement;
  const doneSteps = createSyncedSignal<readonly StudioGuideStep[] | null>(studioCollection.state.guideDoneSteps);
  const mapView = createSyncedSignal<{ mapState: StudioMapState; repoLabel: string; hasShownDrawnMap: boolean }>({ mapState: 'drawn', repoLabel: '', hasShownDrawnMap: false });
  const readFacts = () => ({ doneSteps: doneSteps.read(), ...mapView.read() });
  const shape = (): StudioGuideShape => studioGuideShape(readFacts());

  mountIsland(element, () => {
    createEffect(shape, (currentShape) => {
      element.hidden = currentShape.isHidden;
      element.dataset.place = currentShape.isWelcome ? 'center' : 'corner';
    });
    return <StudioGuide shape={shape()} />;
  }, { lifecycleHost: document.documentElement });

  watchCollection(studioCollection, (state) => state.guideDoneSteps?.join(' ') ?? null, () => {
    doneSteps.update(studioCollection.state.guideDoneSteps);
    flush();
  });
  void studioGuideAction({ step: null });

  return {
    element,
    show: (mapState, repoLabel) => {
      mapView.update((previous) => ({ mapState, repoLabel, hasShownDrawnMap: previous.hasShownDrawnMap || mapState === 'drawn' }));
      flush();
    },
    markDone: (step) => {
      if (doneSteps.peek()?.includes(step)) return Promise.resolve();
      return studioGuideAction({ step }).then(() => {});
    },
    isShowingWelcome: () => !element.hidden && isWelcomeShown({ doneSteps: doneSteps.peek(), ...mapView.peek() }),
  };
}
