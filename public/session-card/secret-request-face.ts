import { snapshot } from 'solid-js';
import type { SecretDecision, SecretRequestCard } from '#shared/contracts/secrets.ts';
import { settingsHash } from '../settings-link.ts';
import secretDecisionAction from '../state/actions/secret-decision.ts';
import { onSecretsApplied, secretCardOf } from '../state/collections/secrets.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import { sessionPendingRequestKey } from '../state/sessions-core.ts';
import { runSessionAction } from './card-actions.ts';
import { sessionUIs } from './card-registry.ts';
import type { SessionUi } from './card-registry.ts';
import { mountSecretRequest } from './SecretRequest.tsx';
import type { SecretRequestFace } from './SecretRequest.tsx';
import { choiceWaitingForFocus, newValuesOf, unfilledText } from './secret-request-core.ts';
import './secret-request-face.css';

const faceBySessionId = new Map<string, SecretRequestFace>();
const shownCardKeyBySessionId = new Map<string, string>();

const VAULT_SETTINGS_SECTION_ID = 'machine-vault';

type Choice = SecretDecision['choice'];

function isDecisionPending(sessionId: string): boolean {
  return sessionsCollection.state.pendingRequests.includes(sessionPendingRequestKey('secret-decision', sessionId));
}

function choiceButtonOf(element: Element | null): HTMLButtonElement | null {
  return element instanceof HTMLButtonElement && element.closest('.secret-request-actions') !== null ? element : null;
}

function keepChoiceFocus(sessionId: string, isDisabled: boolean, focusedBefore: Element | null, waitingChoice: HTMLButtonElement | null): HTMLButtonElement | null {
  const focusedChoice = choiceButtonOf(focusedBefore);
  const isFocusedChoiceOnCard = faceBySessionId.get(sessionId)?.host.contains(focusedChoice) === true;
  if (!isDisabled && waitingChoice && (document.activeElement === document.body || document.activeElement === waitingChoice)) waitingChoice.focus({ preventScroll: true });
  return choiceWaitingForFocus({ isDisabled, focusedChoice: isFocusedChoiceOnCard ? focusedChoice : null, waitingChoice });
}

function showFieldError(sessionId: string, message: string): void {
  faceBySessionId.get(sessionId)?.showFieldError(message);
}

function decide(decision: SecretDecision): void {
  void runSessionAction(decision.id, secretDecisionAction(decision));
}

function sendChoice(sessionId: string, choice: Choice, typedValues: ReadonlyMap<string, string>): void {
  const card = secretCardOf(sessionId);
  const names = [...(card?.names ?? [])];
  if (choice === 'deny' || !card || card.missingNames.length === 0) {
    decide({ id: sessionId, choice, names });
    return;
  }
  const refusalText = unfilledText(card, typedValues);
  showFieldError(sessionId, refusalText);
  if (refusalText !== '') return;
  decide({ id: sessionId, choice, names, newValuesByName: newValuesOf(card, typedValues) });
}

function closeSecretRequest(sessionId: string): void {
  faceBySessionId.get(sessionId)?.close();
  faceBySessionId.delete(sessionId);
  shownCardKeyBySessionId.delete(sessionId);
}

function mountFace(ui: SessionUi, sessionId: string, card: SecretRequestCard): SecretRequestFace {
  let waitingChoice: HTMLButtonElement | null = null;
  return mountSecretRequest(ui.termWrap, card, {
    isDecisionPending: () => isDecisionPending(sessionId),
    choose: (choice, typedValues) => sendChoice(sessionId, choice, typedValues),
    keepChoiceFocus: (isDisabled, focusedBefore) => { waitingChoice = keepChoiceFocus(sessionId, isDisabled, focusedBefore, waitingChoice); },
    sourceHref: settingsHash(VAULT_SETTINGS_SECTION_ID),
  });
}

function cardKey(card: SecretRequestCard): string {
  return JSON.stringify(card);
}

export function paintSecretRequest(sessionId: string): void {
  const ui = sessionUIs.get(sessionId);
  const card = secretCardOf(sessionId);
  if (!card || !ui) {
    closeSecretRequest(sessionId);
    return;
  }
  const face = faceBySessionId.get(sessionId);
  if (face && face.host.parentElement !== ui.card) ui.termWrap.before(face.host);
  if (face && shownCardKeyBySessionId.get(sessionId) === cardKey(card)) return;
  shownCardKeyBySessionId.set(sessionId, cardKey(card));
  if (face) {
    face.showCard(snapshot(card));
    return;
  }
  faceBySessionId.set(sessionId, mountFace(ui, sessionId, snapshot(card)));
}

export function closeSecretRequestUnlessRebuilt(sessionId: string): void {
  queueMicrotask(() => { if (!sessionUIs.has(sessionId)) closeSecretRequest(sessionId); });
}

onSecretsApplied((message) => {
  if (message.type === 'session-secret-request') paintSecretRequest(message.id);
  if (message.type !== 'secret-requests-snapshot') return;
  for (const sessionId of new Set([...faceBySessionId.keys(), ...Object.keys(message.requests)])) paintSecretRequest(sessionId);
});
