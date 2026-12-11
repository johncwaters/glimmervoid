import type { SecretRequestCard } from '#shared/contracts/secrets.ts';

const WAITING_TEXT = 'Waiting on your password manager. Confirm there if it asks.';
const DECISION_PENDING_TEXT = 'Waiting for the server';
export const NEEDS_SOURCE_TEXT = 'Nothing is shared until you allow it. First, pick where Glimmervoid reads secrets from.';
export const ALWAYS_ALLOW_HINT = 'Always allow skips this card for these names in this project. Your password manager may still ask you to confirm. Revoke it in Settings > Vault.';
export const MISSING_VALUE_TEXT = 'Type the value to save it to the Glimmervoid vault, then allow. Surrounding spaces and line breaks are dropped.';
export const SECRET_DESTINATION_TEXT = '.env.local in this worktree';

interface SecretRequestDisplay {
  namesText: string;
  readingText: string;
  fromText: string;
  needsSource: boolean;
  isReading: boolean;
  failure: { message: string; detail: string } | null;
  reason: string | null;
  fieldNames: readonly string[];
  rejectedText: string;
}

export function secretRequestDisplayOf(card: SecretRequestCard): SecretRequestDisplay {
  const failure = card.phase === 'failed' ? card.failure : null;
  const isReading = card.phase === 'reading';
  return {
    namesText: namesText(card.names),
    readingText: `${card.readingName === null ? '' : `Reading ${card.readingName}. `}${WAITING_TEXT}`,
    fromText: card.from ?? '',
    needsSource: card.phase === 'needs-source',
    isReading,
    failure,
    reason: failure === null ? card.reason : null,
    fieldNames: card.missingNames,
    rejectedText: rejectedTextOf(card),
  };
}

function rejectedTextOf({ rejectedNames, missingNames }: SecretRequestCard): string {
  const typedNames = rejectedNames.filter((name) => missingNames.includes(name));
  const rereadNames = rejectedNames.filter((name) => !missingNames.includes(name));
  const typedLine = typedNames.length === 0 ? '' : `The agent says the saved value of ${namesText(typedNames)} was rejected.`;
  const rereadLine = rereadNames.length === 0 ? '' : `The agent says the value of ${namesText(rereadNames)} was rejected. Update it in your password manager, then allow so Glimmervoid reads it again.`;
  return [typedLine, rereadLine].filter((line) => line !== '').join(' ');
}

export function statusTextOf({ isReading, readingText }: SecretRequestDisplay, isDecisionPending: boolean): string {
  if (isReading) return readingText;
  return isDecisionPending ? DECISION_PENDING_TEXT : '';
}

function namesText(names: readonly string[]): string {
  return names.join(', ');
}

export function unfilledText(card: SecretRequestCard, typedValues: ReadonlyMap<string, string>): string {
  const unfilledNames = card.missingNames.filter((name) => (typedValues.get(name) ?? '').trim() === '');
  return unfilledNames.length === 0 ? '' : `Type a value for ${namesText(unfilledNames)} first.`;
}

export function newValuesOf(card: SecretRequestCard, typedValues: ReadonlyMap<string, string>): Record<string, string> {
  return Object.fromEntries(card.missingNames.map((name) => [name, typedValues.get(name) ?? '']));
}

interface ChoiceFocusFacts {
  isDisabled: boolean;
  focusedChoice: HTMLButtonElement | null;
  waitingChoice: HTMLButtonElement | null;
}

export function choiceWaitingForFocus({ isDisabled, focusedChoice, waitingChoice }: ChoiceFocusFacts): HTMLButtonElement | null {
  return isDisabled ? focusedChoice ?? waitingChoice : null;
}
