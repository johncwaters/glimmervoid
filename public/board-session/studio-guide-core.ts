import type { StudioGuideStep } from '#shared/contracts/studio-guide.ts';

export type StudioMapState = 'drawn' | 'absent' | 'building' | 'failed';

export const GUIDE_STEPS: readonly StudioGuideStep[] = ['talk', 'branch', 'diff', 'progress'];
export const CORNER_TITLE_TEXT = 'Getting started';
export const WELCOME_LEAD_TEXT = 'Each box is a part of the repo. Agents show up on the boxes they work on.';
export const STEP_TEXT_BY_STEP: Readonly<Record<StudioGuideStep, string>> = {
  talk: 'Tell the Orchestrator what you want below',
  branch: 'Click a box to start an agent on just that part',
  diff: 'Hover a tinted box to see what changed',
  progress: 'Ask "how is it going?" any time',
};

const WELCOME_TITLE_TEXT = 'Your repo as a map';
const FAILED_TEXT = 'The map could not be drawn yet; the Orchestrator still works, and the map retries on its own.';

interface StudioGuideFacts {
  doneSteps: readonly StudioGuideStep[] | null;
  mapState: StudioMapState;
  repoLabel: string;
  hasShownDrawnMap: boolean;
}

export interface StudioGuideShape {
  isHidden: boolean;
  isWelcome: boolean;
  title: string;
  mapText: string;
  isMapFailed: boolean;
  doneSteps: ReadonlySet<StudioGuideStep>;
}

export function isWelcomeShown(facts: StudioGuideFacts): boolean {
  return !facts.hasShownDrawnMap && (facts.mapState === 'building' || facts.mapState === 'failed');
}

export function studioGuideShape(facts: StudioGuideFacts): StudioGuideShape {
  const doneSteps = new Set(facts.doneSteps ?? []);
  const isFinished = facts.doneSteps !== null && GUIDE_STEPS.every((step) => doneSteps.has(step));
  const isWelcome = isWelcomeShown(facts);
  const isMapFailed = facts.mapState === 'failed';
  return {
    isHidden: facts.doneSteps === null || isFinished,
    isWelcome,
    title: isWelcome ? WELCOME_TITLE_TEXT : CORNER_TITLE_TEXT,
    mapText: isMapFailed ? FAILED_TEXT : `Drawing the map of ${facts.repoLabel}`,
    isMapFailed,
    doneSteps,
  };
}
