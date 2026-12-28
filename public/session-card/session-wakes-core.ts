import type { WakeView } from '#shared/contracts/wakes.ts';

export const WAKES_HINT = 'Scheduled and pack-source wakes for this session. Timed wakes type into the session when due; pack wakes fire when new events arrive.';
export const WAKES_LIST_LABEL = 'Wakes set for this session';

export interface WakeRow {
  id: string;
  timeText: string;
  scheduleText: string;
  text: string;
  cancelLabel: string;
}

function scheduleTextOf(wake: WakeView): string {
  if (wake.kind === 'cron') return `cron ${wake.pattern ?? ''}`;
  if (wake.kind === 'source') return `pack ${wake.pattern ?? ''}`;
  return wake.id;
}

export function wakeRowOf(wake: WakeView, timeText: string): WakeRow {
  return {
    id: wake.id,
    timeText,
    scheduleText: scheduleTextOf(wake),
    text: wake.text,
    cancelLabel: `Cancel wake ${wake.id}`,
  };
}

interface WakeFocusFacts {
  isFocusOnRow: boolean;
  isFocusHeldForPressedWake: boolean;
  isFocusedRowShown: boolean;
  isPressedRowShown: boolean;
  isPressedCancelPending: boolean;
}

export function wakeFocusTarget(facts: WakeFocusFacts): 'focused-control' | 'pressed-button' | 'list' | null {
  if (facts.isFocusOnRow) return facts.isFocusedRowShown ? 'focused-control' : 'list';
  if (!facts.isFocusHeldForPressedWake) return null;
  if (!facts.isPressedRowShown) return 'list';
  return facts.isPressedCancelPending ? null : 'pressed-button';
}
