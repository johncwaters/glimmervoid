export interface FocusCenterFacts {
  hasCenter: boolean;
  hasSessions: boolean;
}

export interface FocusCenterShape {
  isEmptyShown: boolean;
  isCopyShown: boolean;
}

export const NO_SESSION_TITLE = 'No session selected';
export const NO_SESSION_DESCRIPTION = 'Select a session from the rail on the left to focus it here.';

export function focusCenterShape(facts: FocusCenterFacts): FocusCenterShape {
  return { isEmptyShown: !facts.hasCenter, isCopyShown: facts.hasSessions };
}

export function isSameCenterFacts(previous: FocusCenterFacts, next: FocusCenterFacts): boolean {
  return previous.hasCenter === next.hasCenter && previous.hasSessions === next.hasSessions;
}
