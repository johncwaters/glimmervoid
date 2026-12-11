import { For, Show, createEffect } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SecretDecision, SecretRequestCard } from '#shared/contracts/secrets.ts';
import { paintStatusIcon } from '../status-icon.ts';
import { createLineIcon, KEY_ICON_PATH } from '../svg-dom.ts';
import { Button, LinkButton } from '../ui/Button.tsx';
import { Disclosure } from '../ui/Disclosure.tsx';
import { detailsBlockDescriptor } from '../ui/disclosure-core.ts';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { ALWAYS_ALLOW_HINT, MISSING_VALUE_TEXT, NEEDS_SOURCE_TEXT, SECRET_DESTINATION_TEXT, secretRequestDisplayOf, statusTextOf } from './secret-request-core.ts';

interface SecretRequestHandlers {
  isDecisionPending: () => boolean;
  choose: (choice: SecretDecision['choice'], typedValues: ReadonlyMap<string, string>) => void;
  keepChoiceFocus: (isDisabled: boolean, focusedBefore: Element | null) => void;
  sourceHref: string;
}

interface SecretRequestProps extends SecretRequestHandlers {
  card: SecretRequestCard;
  fieldErrorText: string;
  clearFieldError: () => void;
}

export interface SecretRequestFace {
  host: HTMLElement;
  showCard: (card: SecretRequestCard) => void;
  showFieldError: (message: string) => void;
  close: () => void;
}

function SecretRequest(props: SecretRequestProps): JSX.Element {
  const display = () => secretRequestDisplayOf(props.card);
  const inputByName = new Map<string, HTMLInputElement>();
  const typedValues = () => new Map([...inputByName].filter(([, input]) => input.isConnected).map(([name, input]) => [name, input.value]));
  const choose = (choice: SecretDecision['choice']): void => { props.choose(choice, typedValues()); };
  const areChoicesDisabled = () => display().isReading || props.isDecisionPending();
  const statusText = () => statusTextOf(display(), props.isDecisionPending());

  createEffect(
    () => ({ isDisabled: areChoicesDisabled(), focusedBefore: document.activeElement }),
    ({ isDisabled, focusedBefore }) => { props.keepChoiceFocus(isDisabled, focusedBefore); },
  );

  return (
    <div class="secret-request-layout">
      <span class="secret-request-icon">{createLineIcon(KEY_ICON_PATH, '1.5')}</span>
      <div class="secret-request-title">Agent wants <code class="secret-request-names">{display().namesText}</code></div>
      <div class="secret-request-actions">
        <Button variant="secondary" label="Deny" disabled={areChoicesDisabled()} onClick={() => choose('deny')} />
        <Show when={!display().needsSource} fallback={<LinkButton variant="primary" label="Choose source" href={props.sourceHref} />}>
          <Button variant="secondary" label="Always allow" disabled={areChoicesDisabled()} onClick={() => choose('allow-always')} />
          <Button variant="primary" label="Allow once" disabled={areChoicesDisabled()} onClick={() => choose('allow-once')} />
        </Show>
      </div>
      <div class="secret-request-status">
        <div class="secret-request-line" role="status">
          <Show when={statusText() !== ''}>
            <span ref={(element) => paintStatusIcon(element, 'working')} class="secret-request-status-icon" />
            <span class="secret-request-value">{statusText()}</span>
          </Show>
        </div>
        <Show
          when={!display().needsSource}
          fallback={<div class="secret-request-line" data-covered={statusText() === '' ? undefined : ''}>{NEEDS_SOURCE_TEXT}</div>}
        >
          <div class="secret-request-line" data-covered={statusText() === '' ? undefined : ''}>
            <span class="secret-request-key">from</span><span class="secret-request-value">{display().fromText}</span>
            <span class="secret-request-key">into</span><span class="secret-request-value">{SECRET_DESTINATION_TEXT}</span>
          </div>
        </Show>
      </div>
      <Show when={display().failure}>
        {(failure) => (
          <div class="secret-request-failure" role="alert">
            <span class="secret-request-failure-text">{failure().message}</span>
            <Show when={failure().detail}>
              {(detail) => <Disclosure class="secret-request-details" summary={detailsBlockDescriptor(detail()).summary} body={<pre class={detailsBlockDescriptor(detail()).bodyClassName}>{detail()}</pre>} />}
            </Show>
          </div>
        )}
      </Show>
      <Show when={display().reason}>
        {(reason) => <div class="secret-request-reason"><span class="secret-request-key">agent's reason</span><q class="secret-request-reason-text">{reason()}</q></div>}
      </Show>
      <Show when={display().rejectedText}>
        {(rejectedText) => <div class="secret-request-line" hidden={display().isReading}>{rejectedText()}</div>}
      </Show>
      <Show when={display().fieldNames.length > 0}>
        <div class="secret-request-line" hidden={display().isReading}>{MISSING_VALUE_TEXT}</div>
        <div class="secret-request-fields" hidden={display().isReading}>
          <For each={display().fieldNames}>
            {(name) => (
              <label class="secret-request-field">
                <span class="secret-request-key">{name}</span>
                <input
                  ref={(element) => { inputByName.set(name, element); }}
                  class="dialog-input secret-request-field-input"
                  type="password"
                  autocomplete="new-password"
                  spellcheck={false}
                  onInput={() => props.clearFieldError()}
                />
              </label>
            )}
          </For>
        </div>
        <div class="secret-request-field-error" role="alert" hidden={display().isReading || props.fieldErrorText === ''}>{props.fieldErrorText}</div>
      </Show>
      <Show when={!display().needsSource}>
        <div class="secret-request-hint">{ALWAYS_ALLOW_HINT}</div>
      </Show>
    </div>
  );
}

export function mountSecretRequest(nextSibling: HTMLElement, initialCard: SecretRequestCard, handlers: SecretRequestHandlers): SecretRequestFace {
  const card = createSyncedSignal(initialCard);
  const fieldErrorText = createSyncedSignal('');
  const host = document.createElement('div');
  host.className = 'secret-request';
  host.role = 'group';
  host.ariaLabel = 'Secret request';
  nextSibling.before(host);
  const disposeIsland = mountIsland(host, () => <SecretRequest card={card.read()} fieldErrorText={fieldErrorText.read()} clearFieldError={() => { fieldErrorText.update(''); }} {...handlers} />, { lifecycleHost: document.body });
  return {
    host,
    showCard: (nextCard) => {
      fieldErrorText.update('');
      card.update(nextCard);
    },
    showFieldError: (message) => { fieldErrorText.update(message); },
    close: () => {
      disposeIsland();
      host.remove();
    },
  };
}
