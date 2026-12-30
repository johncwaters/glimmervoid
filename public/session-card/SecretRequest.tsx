import { For, Show, createEffect, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SecretDecision, SecretRequestCard } from '#shared/contracts/secrets.ts';
import { settingsHash } from '../settings-link.ts';
import secretDecisionAction from '../state/actions/secret-decision.ts';
import { secretCardOf } from '../state/collections/secrets.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import { machineNameOfSession } from '../state/session-servers.ts';
import { sessionPendingRequestKey } from '../state/sessions-core.ts';
import { paintStatusIcon } from '../status-icon.ts';
import { createLineIcon, KEY_ICON_PATH } from '../svg-dom.ts';
import { Button, LinkButton } from '../ui/Button.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { detailsBlockDescriptor } from '../ui/disclosure-core.ts';
import { runSessionAction } from './card-actions.ts';
import { ALWAYS_ALLOW_HINT, MISSING_VALUE_TEXT, NEEDS_SOURCE_TEXT, SECRET_DESTINATION_TEXT, choiceWaitingForFocus, newValuesOf, secretRequestDisplayOf, statusTextOf, unfilledText } from './secret-request-core.ts';
import './secret-request-face.css';

const VAULT_SETTINGS_SECTION_ID = 'machine-vault';

function choiceButtonOf(element: Element | null): HTMLButtonElement | null {
  return element instanceof HTMLButtonElement && element.closest('.secret-request-actions') !== null ? element : null;
}

function submitSecretChoice(
  sessionId: string,
  card: SecretRequestCard,
  choice: SecretDecision['choice'],
  typedValues: ReadonlyMap<string, string>,
  setFieldErrorText: (message: string) => void,
): void {
  const names = [...card.names];
  if (choice === 'deny' || card.missingNames.length === 0) {
    setFieldErrorText('');
    runSessionAction(sessionId, secretDecisionAction({ id: sessionId, choice, names })).catch((error: unknown) => {
      setFieldErrorText(error instanceof Error ? error.message : 'Could not send secret decision');
    });
    return;
  }
  const refusalText = unfilledText(card, typedValues);
  setFieldErrorText(refusalText);
  if (refusalText !== '') return;
  runSessionAction(sessionId, secretDecisionAction({ id: sessionId, choice, names, newValuesByName: newValuesOf(card, typedValues) })).catch((error: unknown) => {
    setFieldErrorText(error instanceof Error ? error.message : 'Could not send secret decision');
  });
}

function SecretRequestStatus(props: { statusText: string; needsSource: boolean; fromText: string; toText: string; failure: { message: string; detail: string } | null }): JSX.Element {
  return (
    <>
      <div class="secret-request-status">
        <div class="secret-request-line" role="status">
          <Show when={props.statusText !== ''}>
            <span ref={(element) => paintStatusIcon(element, 'working')} class="secret-request-status-icon" />
            <span class="secret-request-value">{props.statusText}</span>
          </Show>
        </div>
        <Show when={!props.needsSource} fallback={<div class="secret-request-line" data-covered={props.statusText === '' ? undefined : ''}>{NEEDS_SOURCE_TEXT}</div>}>
          <div class="secret-request-line" data-covered={props.statusText === '' ? undefined : ''}>
            <span class="secret-request-key">from</span><span class="secret-request-value">{props.fromText}</span>
            <span class="secret-request-key">to</span><span class="secret-request-value">{props.toText}</span>
          </div>
        </Show>
      </div>
      <Show when={props.failure}>
        {(failure) => (
          <div class="secret-request-failure" role="alert">
            <span class="secret-request-failure-text">{failure().message}</span>
            <Show when={failure().detail}>
              {(detail) => <Disclosure class="secret-request-details" summary={detailsBlockDescriptor(detail()).summary} body={<pre class={detailsBlockDescriptor(detail()).bodyClassName}>{detail()}</pre>} />}
            </Show>
          </div>
        )}
      </Show>
    </>
  );
}

function SecretRequestFields(props: {
  fieldNames: readonly string[];
  isReading: boolean;
  fieldErrorText: string;
  inputByName: Map<string, HTMLInputElement>;
  onClearError: () => void;
}): JSX.Element {
  return (
    <Show when={props.fieldNames.length > 0}>
      <div class="secret-request-line" hidden={props.isReading}>{MISSING_VALUE_TEXT}</div>
      <div class="secret-request-fields" hidden={props.isReading}>
        <For each={props.fieldNames}>
          {(name) => (
            <label class="secret-request-field">
              <span class="secret-request-key">{name}</span>
              <input
                ref={(element) => { props.inputByName.set(name, element); }}
                class="dialog-input secret-request-field-input"
                type="password"
                autocomplete="new-password"
                spellcheck={false}
                onInput={props.onClearError}
              />
            </label>
          )}
        </For>
      </div>
      <ErrorLine text={props.isReading ? '' : props.fieldErrorText} />
    </Show>
  );
}

function SecretRequestCardView(props: { sessionId: string; card: SecretRequestCard }): JSX.Element {
  const [fieldErrorText, setFieldErrorText] = createSignal('');
  const inputByName = new Map<string, HTMLInputElement>();
  let host: HTMLElement | null = null;
  let waitingChoice: HTMLButtonElement | null = null;

  const placeText = () => {
    const machineName = machineNameOfSession(props.sessionId);
    return machineName === null ? '' : ` on ${machineName}`;
  };
  const display = () => secretRequestDisplayOf(props.card);
  const isDecisionPending = () => sessionsCollection.state.pendingRequests.includes(sessionPendingRequestKey('secret-decision', props.sessionId));
  const areChoicesDisabled = () => display().isReading || isDecisionPending();
  const statusText = () => statusTextOf(display(), isDecisionPending());
  const sourceHref = settingsHash(VAULT_SETTINGS_SECTION_ID);

  const choose = (choice: SecretDecision['choice']): void => {
    const typedValues = new Map([...inputByName].filter(([, input]) => input.isConnected).map(([name, input]) => [name, input.value]));
    submitSecretChoice(props.sessionId, props.card, choice, typedValues, setFieldErrorText);
  };

  createEffect(() => props.card, () => { setFieldErrorText(''); }, { defer: true });
  createEffect(
    () => ({ isDisabled: areChoicesDisabled(), focusedBefore: document.activeElement }),
    ({ isDisabled, focusedBefore }) => {
      const focusedChoice = choiceButtonOf(focusedBefore);
      const isFocusedChoiceOnCard = host?.contains(focusedChoice) === true;
      if (!isDisabled && waitingChoice && (document.activeElement === document.body || document.activeElement === waitingChoice)) waitingChoice.focus({ preventScroll: true });
      waitingChoice = choiceWaitingForFocus({ isDisabled, focusedChoice: isFocusedChoiceOnCard ? focusedChoice : null, waitingChoice });
    },
  );

  return (
    <section ref={(element) => { host = element; }} class="display-card secret-request" aria-label="Secret request">
      <div class="secret-request-layout">
        <span class="secret-request-icon">{createLineIcon(KEY_ICON_PATH, '1.5')}</span>
        <div class="secret-request-title">Agent{placeText()} wants <code class="secret-request-names">{display().namesText}</code></div>
        <div class="secret-request-actions">
          <Button variant="secondary" label="Deny" disabled={areChoicesDisabled()} onClick={() => choose('deny')} />
          <Show when={!display().needsSource} fallback={<LinkButton variant="primary" label="Choose source" href={sourceHref} />}>
            <Button variant="secondary" label="Always allow" disabled={areChoicesDisabled()} onClick={() => choose('allow-always')} />
            <Button variant="primary" label="Allow once" disabled={areChoicesDisabled()} onClick={() => choose('allow-once')} />
          </Show>
        </div>
        <SecretRequestStatus statusText={statusText()} needsSource={display().needsSource} fromText={display().fromText} toText={`${SECRET_DESTINATION_TEXT}${placeText()}`} failure={display().failure} />
        <Show when={display().reason}>{(reason) => <div class="secret-request-reason"><span class="secret-request-key">agent's reason</span><q class="secret-request-reason-text">{reason()}</q></div>}</Show>
        <Show when={display().rejectedText}>{(rejectedText) => <div class="secret-request-line" hidden={display().isReading}>{rejectedText()}</div>}</Show>
        <SecretRequestFields fieldNames={display().fieldNames} isReading={display().isReading} fieldErrorText={fieldErrorText()} inputByName={inputByName} onClearError={() => setFieldErrorText('')} />
        <Show when={!display().needsSource}><div class="secret-request-hint">{ALWAYS_ALLOW_HINT}</div></Show>
      </div>
    </section>
  );
}

export function SessionSecretRequest(props: { sessionId: string | null }): JSX.Element {
  const activeEntry = () => {
    if (props.sessionId === null) return [];
    const card = secretCardOf(props.sessionId);
    return card === null ? [] : [{ sessionId: props.sessionId, card }];
  };
  return (
    <For each={activeEntry()} keyed={(entry) => entry.sessionId}>
      {(entry) => <SecretRequestCardView sessionId={entry().sessionId} card={entry().card} />}
    </For>
  );
}
