import { el } from '../dom-helpers.ts';
import studioGuideAction from '../state/actions/studio-guide.ts';
import studioCollection from '../state/collections/studio.ts';
import { watchCollection } from '../state/define-collection.ts';
import type { StudioGuideStep } from '#shared/contracts/studio-guide.ts';

const WELCOME_TITLE_TEXT = 'Your repo as a map';
const CORNER_TITLE_TEXT = 'Getting started';
const WELCOME_LEAD_TEXT = 'Each box is a part of the repo. Agents show up on the boxes they work on.';
const FAILED_TEXT = 'The map could not be drawn yet; the Orchestrator still works, and the map retries on its own.';
const STEP_TEXT_BY_STEP: Record<StudioGuideStep, string> = {
  talk: 'Tell the Orchestrator what you want below',
  branch: 'Click a box to start an agent on just that part',
  diff: 'Hover a tinted box to see what changed',
  progress: 'Ask "how is it going?" any time',
};
const GUIDE_STEPS: readonly StudioGuideStep[] = ['talk', 'branch', 'diff', 'progress'];

export type StudioMapState = 'drawn' | 'absent' | 'building' | 'failed';

export interface StudioGuide {
  element: HTMLElement;
  show(mapState: StudioMapState, repoLabel: string): void;
  markDone(step: StudioGuideStep): Promise<void>;
  isShowingWelcome(): boolean;
}

function buildingTextOf(repoLabel: string): string {
  return `Drawing the map of ${repoLabel}`;
}

export function createStudioGuide(): StudioGuide {
  const element = el('aside', 'bs-guide');
  element.hidden = true;
  element.setAttribute('aria-label', CORNER_TITLE_TEXT);
  const title = el('p', 'bs-guide-title');
  const lead = el('p', 'bs-guide-lead', WELCOME_LEAD_TEXT);
  const stepList = el('ol', 'bs-guide-steps');
  const stepRowByStep = new Map(GUIDE_STEPS.map((step) => {
    const row = el('li', 'bs-guide-step');
    row.append(el('span', 'bs-guide-step-mark', String(GUIDE_STEPS.indexOf(step) + 1)), el('span', 'bs-guide-step-text', STEP_TEXT_BY_STEP[step]));
    stepList.append(row);
    return [step, row] as const;
  }));
  const mapLine = el('p', 'bs-guide-map');
  mapLine.setAttribute('role', 'status');
  element.append(title, lead, stepList, mapLine);

  let shownMapState: StudioMapState = 'drawn';
  let shownRepoLabel = '';
  let hasShownDrawnMap = false;

  const isShowingWelcome = () => !hasShownDrawnMap && (shownMapState === 'building' || shownMapState === 'failed');

  const doneStepsOf = (): ReadonlySet<StudioGuideStep> | null => {
    const guideDoneSteps = studioCollection.state.guideDoneSteps;
    return guideDoneSteps === null ? null : new Set(guideDoneSteps);
  };

  const isFinished = () => {
    const doneSteps = doneStepsOf();
    return doneSteps !== null && GUIDE_STEPS.every((step) => doneSteps.has(step));
  };

  const paint = () => {
    const doneSteps = doneStepsOf();
    element.hidden = doneSteps === null || isFinished();
    if (element.hidden) return;
    const isWelcome = isShowingWelcome();
    element.dataset.place = isWelcome ? 'center' : 'corner';
    title.textContent = isWelcome ? WELCOME_TITLE_TEXT : CORNER_TITLE_TEXT;
    lead.hidden = !isWelcome;
    mapLine.hidden = !isWelcome;
    mapLine.dataset.failed = String(shownMapState === 'failed');
    mapLine.textContent = shownMapState === 'failed' ? FAILED_TEXT : buildingTextOf(shownRepoLabel);
    for (const [step, row] of stepRowByStep) row.toggleAttribute('data-done', doneSteps?.has(step) === true);
  };

  watchCollection(studioCollection, (state) => state.guideDoneSteps?.join(' ') ?? null, () => paint());
  void studioGuideAction({ step: null });

  return {
    element,
    show: (mapState, repoLabel) => {
      shownMapState = mapState;
      shownRepoLabel = repoLabel;
      hasShownDrawnMap = hasShownDrawnMap || mapState === 'drawn';
      paint();
    },
    markDone: (step) => {
      if (doneStepsOf()?.has(step)) return Promise.resolve();
      return studioGuideAction({ step }).then(() => {});
    },
    isShowingWelcome: () => !element.hidden && isShowingWelcome(),
  };
}
