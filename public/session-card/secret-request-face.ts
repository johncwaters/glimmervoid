import type { SecretDecision, SecretRequestCard } from '#shared/contracts/secrets.ts';
import { el } from '../dom-helpers.ts';
import { settingsHash } from '../settings-link.ts';
import { paintStatusIcon } from '../status-icon.ts';
import secretDecisionAction from '../state/actions/secret-decision.ts';
import { onSecretsApplied, secretCardOf } from '../state/collections/secrets.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import { watchCollection } from '../state/define-collection.ts';
import { sessionPendingRequestKey } from '../state/sessions-core.ts';
import { createLineIcon, KEY_ICON_PATH } from '../svg-dom.ts';
import { button, linkButton } from '../ui/button.ts';
import { detailsBlock } from '../ui/disclosure.ts';
import { runSessionAction } from './card-actions.ts';
import { sessionUIs } from './card-registry.ts';
import './secret-request-face.css';

const requestElementBySessionId = new Map<string, HTMLElement>();
const typedValuesBySessionId = new Map<string, Map<string, string>>();
const fieldErrorBySessionId = new Map<string, HTMLElement>();

const VAULT_SETTINGS_SECTION_ID = 'machine-vault';
const WAITING_TEXT = 'Waiting on your password manager. Confirm there if it asks.';
const NEEDS_SOURCE_TEXT = 'Nothing is shared until you allow it. First, pick where Glimmervoid reads secrets from.';
const ALWAYS_ALLOW_HINT = 'Always allow skips this card for these names in this project. Your password manager may still ask you to confirm. Revoke it in Settings > Vault.';

type Choice = SecretDecision['choice'];

let choiceButtonDisabledInFocus: HTMLButtonElement | null = null;

function isDecisionPending(sessionId: string): boolean {
  return sessionsCollection.state.pendingRequests.includes(sessionPendingRequestKey('secret-decision', sessionId));
}

function areChoicesDisabled(sessionId: string): boolean {
  return secretCardOf(sessionId)?.phase === 'reading' || isDecisionPending(sessionId);
}

function paintChoiceButtons(sessionId: string, request: HTMLElement): void {
  const isDisabled = areChoicesDisabled(sessionId);
  for (const btnChoice of request.querySelectorAll<HTMLButtonElement>('.secret-request-actions button')) {
    if (isDisabled && document.activeElement === btnChoice) choiceButtonDisabledInFocus = btnChoice;
    btnChoice.disabled = isDisabled;
    if (isDisabled || btnChoice !== choiceButtonDisabledInFocus) continue;
    choiceButtonDisabledInFocus = null;
    if (document.activeElement === document.body || document.activeElement === btnChoice) btnChoice.focus({ preventScroll: true });
  }
}

function decide(decision: SecretDecision): void {
  void runSessionAction(decision.id, secretDecisionAction(decision));
}

function typedValuesOf(sessionId: string): Map<string, string> {
  const typedValues = typedValuesBySessionId.get(sessionId) ?? new Map<string, string>();
  typedValuesBySessionId.set(sessionId, typedValues);
  return typedValues;
}

function showFieldError(sessionId: string, message: string): void {
  const fieldError = fieldErrorBySessionId.get(sessionId);
  if (!fieldError) return;
  fieldError.textContent = message;
  fieldError.hidden = message === '';
}

function sendChoice(sessionId: string, choice: Choice): void {
  const card = secretCardOf(sessionId);
  const names = [...(card?.names ?? [])];
  if (choice === 'deny' || !card || card.missingNames.length === 0) {
    decide({ id: sessionId, choice, names });
    return;
  }
  const typedValues = typedValuesOf(sessionId);
  const unfilledNames = card.missingNames.filter((name) => (typedValues.get(name) ?? '').trim() === '');
  if (unfilledNames.length > 0) {
    showFieldError(sessionId, `Type a value for ${namesText(unfilledNames)} first.`);
    return;
  }
  const newValuesByName = Object.fromEntries(card.missingNames.map((name) => [name, typedValues.get(name) ?? '']));
  showFieldError(sessionId, '');
  decide({ id: sessionId, choice, names, newValuesByName });
}

function namesText(names: readonly string[]): string {
  return names.join(', ');
}

function choiceButtons(sessionId: string, isDisabled: boolean): HTMLElement {
  const actions = el('div', 'secret-request-actions');
  actions.append(
    button({ variant: 'secondary', label: 'Deny', disabled: isDisabled, onClick: () => sendChoice(sessionId, 'deny') }),
    button({ variant: 'secondary', label: 'Always allow', disabled: isDisabled, onClick: () => sendChoice(sessionId, 'allow-always') }),
    button({ variant: 'primary', label: 'Allow once', disabled: isDisabled, onClick: () => sendChoice(sessionId, 'allow-once') }),
  );
  return actions;
}

function sourceActions(sessionId: string): HTMLElement {
  const actions = el('div', 'secret-request-actions');
  actions.append(
    button({ variant: 'secondary', label: 'Deny', disabled: isDecisionPending(sessionId), onClick: () => sendChoice(sessionId, 'deny') }),
    linkButton({ variant: 'primary', label: 'Choose source', href: settingsHash(VAULT_SETTINGS_SECTION_ID) }),
  );
  return actions;
}

function keyedText(key: string, text: string): HTMLElement[] {
  return [el('span', 'secret-request-key', key), el('span', 'secret-request-value', text)];
}

function routeLine(from: string): HTMLElement {
  const line = el('div', 'secret-request-line');
  line.append(...keyedText('from', from), ...keyedText('into', '.env.local in this worktree'));
  return line;
}

function waitingLine(readingName: string | null): HTMLElement {
  const line = el('div', 'secret-request-line');
  line.setAttribute('role', 'status');
  const icon = el('span', 'secret-request-status-icon');
  paintStatusIcon(icon, 'working');
  const reading = readingName === null ? '' : `Reading ${readingName}. `;
  line.append(icon, el('span', 'secret-request-value', `${reading}${WAITING_TEXT}`));
  return line;
}

function reasonLine(reason: string): HTMLElement {
  const line = el('div', 'secret-request-reason');
  line.append(el('span', 'secret-request-key', "agent's reason"), el('q', 'secret-request-reason-text', reason));
  return line;
}

function failureLine(failure: NonNullable<SecretRequestCard['failure']>): HTMLElement {
  const block = el('div', 'secret-request-failure');
  block.setAttribute('role', 'alert');
  block.append(el('span', 'secret-request-failure-text', failure.message));
  if (failure.detail === '') return block;
  const details = detailsBlock(failure.detail);
  details.classList.add('secret-request-details');
  block.append(details);
  return block;
}

function valueField(sessionId: string, name: string): HTMLElement {
  const field = el('label', 'secret-request-field');
  const input = el('input', 'dialog-input secret-request-field-input');
  input.type = 'password';
  input.autocomplete = 'new-password';
  input.spellcheck = false;
  input.value = typedValuesOf(sessionId).get(name) ?? '';
  input.addEventListener('input', () => {
    typedValuesOf(sessionId).set(name, input.value);
    showFieldError(sessionId, '');
  });
  field.append(el('span', 'secret-request-key', name), input);
  return field;
}

function missingValueFields(sessionId: string, card: SecretRequestCard): HTMLElement[] {
  if (card.missingNames.length === 0 || card.phase === 'reading') return [];
  const intro = el('div', 'secret-request-line', 'Type the value to save it to the age file, then allow. Surrounding spaces and line breaks are dropped.');
  const fields = el('div', 'secret-request-fields');
  fields.append(...card.missingNames.map((name) => valueField(sessionId, name)));
  const fieldError = el('div', 'secret-request-field-error');
  fieldError.setAttribute('role', 'alert');
  fieldError.hidden = true;
  fieldErrorBySessionId.set(sessionId, fieldError);
  return [intro, fields, fieldError];
}

function statusLine(card: SecretRequestCard): HTMLElement {
  if (card.phase === 'needs-source') return el('div', 'secret-request-line', NEEDS_SOURCE_TEXT);
  if (card.phase === 'reading') return waitingLine(card.readingName);
  return routeLine(card.from ?? '');
}

function detailLine(card: SecretRequestCard): HTMLElement | null {
  if (card.phase === 'failed' && card.failure !== null) return failureLine(card.failure);
  if (card.reason !== null) return reasonLine(card.reason);
  return null;
}

function buildRequest(sessionId: string, card: SecretRequestCard): HTMLElement {
  const request = el('div', 'secret-request');
  request.dataset.phase = card.phase;
  request.setAttribute('role', 'group');
  request.setAttribute('aria-label', 'Secret request');
  const layout = el('div', 'secret-request-layout');
  const icon = el('span', 'secret-request-icon');
  icon.append(createLineIcon(KEY_ICON_PATH, '1.5'));
  const title = el('div', 'secret-request-title');
  title.append('Agent wants ', el('code', 'secret-request-names', namesText(card.names)));
  const actions = card.phase === 'needs-source' ? sourceActions(sessionId) : choiceButtons(sessionId, areChoicesDisabled(sessionId));
  const detail = detailLine(card);
  const hint = card.phase === 'needs-source' ? [] : [el('div', 'secret-request-hint', ALWAYS_ALLOW_HINT)];
  layout.append(icon, title, actions, statusLine(card), ...(detail === null ? [] : [detail]), ...missingValueFields(sessionId, card), ...hint);
  request.append(layout);
  return request;
}

function cardKey(card: SecretRequestCard): string {
  return JSON.stringify(card);
}

function isPaintedCurrent(sessionId: string, cardElement: HTMLElement): boolean {
  const painted = requestElementBySessionId.get(sessionId);
  const card = secretCardOf(sessionId);
  return painted !== undefined && card !== null && painted.dataset.card === cardKey(card) && painted.parentElement === cardElement;
}

function paintSecretRequest(sessionId: string) {
  const ui = sessionUIs.get(sessionId);
  if (ui && isPaintedCurrent(sessionId, ui.card)) return;
  requestElementBySessionId.get(sessionId)?.remove();
  requestElementBySessionId.delete(sessionId);
  const card = secretCardOf(sessionId);
  if (!card) typedValuesBySessionId.delete(sessionId);
  if (!card) fieldErrorBySessionId.delete(sessionId);
  if (!card || !ui) return;
  const request = buildRequest(sessionId, card);
  request.dataset.card = cardKey(card);
  requestElementBySessionId.set(sessionId, request);
  ui.termWrap.before(request);
}

function keepTypedValuesStillMissing(sessionId: string, card: SecretRequestCard | null): void {
  const typedValues = typedValuesBySessionId.get(sessionId);
  if (!typedValues) return;
  for (const name of typedValues.keys()) {
    if (!card?.missingNames.includes(name)) typedValues.delete(name);
  }
}

function repaintSecretRequest(sessionId: string): void {
  keepTypedValuesStillMissing(sessionId, secretCardOf(sessionId));
  paintSecretRequest(sessionId);
}

onSecretsApplied((message) => {
  if (message.type === 'session-secret-request') repaintSecretRequest(message.id);
  if (message.type !== 'secret-requests-snapshot') return;
  for (const sessionId of new Set([...requestElementBySessionId.keys(), ...typedValuesBySessionId.keys(), ...Object.keys(message.requests)])) repaintSecretRequest(sessionId);
});

watchCollection(
  sessionsCollection,
  (state) => state.pendingRequests.join('\0'),
  () => {
    for (const [sessionId, request] of requestElementBySessionId) paintChoiceButtons(sessionId, request);
  },
);

export { paintSecretRequest };
