import { Match, Switch, createEffect, createMemo, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { machineSignInOf } from '../agent-logins.ts';
import { createSignInPresses } from '../dialogs/sign-in-presses.ts';
import { isClickOfEarlierPress } from '../dom-helpers.ts';
import { openExternalUrl } from '../external-link.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button, LinkButton } from '../ui/Button.tsx';
import { TextInput } from '../ui/TextInput.tsx';
import { AGENT_SIGNED_IN_FOR_MODELS, signInTextsOf } from './sign-in-slot-core.ts';
import type { SignInBox } from './sign-in-slot-core.ts';

interface SignInSlotProps {
  box: SignInBox;
  onSkip: () => void;
  panelRef: (element: HTMLElement) => void;
}

const HEADING_ID = 'add-session-sign-in-heading';
const PASTE_LABEL_ID = 'add-session-sign-in-paste-label';
const OPEN_PAGE_LABEL = 'Open the page';

function createSignInFlow(boxOf: () => SignInBox) {
  const { run, isInFlight, failureText, forgetFailure } = createSignInPresses();
  const machineSignIn = machineSignInOf(AGENT_SIGNED_IN_FOR_MODELS);
  const [wasStopped, setWasStopped] = createSignal(false);
  const [pastedAddress, setPastedAddress] = createSignal('');
  let opensPageOnArrival = false;
  const boxKind = createMemo(() => boxOf().kind);
  const pageUrl = createMemo(() => {
    const box = boxOf();
    return box.kind === 'waiting' ? box.pageUrl : null;
  });
  const takesPaste = () => {
    const box = boxOf();
    return box.kind === 'waiting' && box.takesPaste;
  };
  const canSend = () => takesPaste() && pastedAddress().trim() !== '' && !isInFlight('submit');

  createEffect(() => pageUrl(), (url) => {
    if (url === null || !opensPageOnArrival) return;
    opensPageOnArrival = false;
    openExternalUrl(url);
  });

  createEffect(() => boxKind(), (kind) => {
    forgetFailure();
    if (kind !== 'waiting') opensPageOnArrival = false;
  }, { defer: true });

  const start = (): void => {
    opensPageOnArrival = true;
    setWasStopped(false);
    setPastedAddress('');
    run('start', machineSignIn.start, (failure) => { if (failure !== null) opensPageOnArrival = false; });
  };
  const stop = (): void => {
    opensPageOnArrival = false;
    run('stop', machineSignIn.stop, (failure) => { if (failure === null) setWasStopped(true); });
  };
  const send = (): void => {
    if (!canSend()) return;
    const address = pastedAddress();
    setPastedAddress('');
    run('submit', () => machineSignIn.submitCode(address));
  };

  return { boxKind, pageUrl, takesPaste, canSend, pastedAddress, setPastedAddress, isInFlight, start, stop, send, texts: createMemo(() => signInTextsOf(boxOf(), failureText(), wasStopped())) };
}

type SignInFlow = ReturnType<typeof createSignInFlow>;

function SignInActions(props: { flow: SignInFlow; onSkip: () => void }): JSX.Element {
  return (
    <div class="add-session-sign-in-actions">
      <Switch>
        <Match when={props.flow.boxKind() === 'idle'}>
          <Button
            variant="primary"
            label="Sign in with OpenRouter"
            action="start-add-session-sign-in"
            disabled={props.flow.isInFlight('start')}
            onClick={(event) => { if (!isClickOfEarlierPress(event)) props.flow.start(); }}
            onKeyDown={(event) => { if (event.repeat && event.key === 'Enter') event.preventDefault(); }}
          />
        </Match>
        <Match when={props.flow.pageUrl()}>
          {(url) => <LinkButton variant="primary" label={OPEN_PAGE_LABEL} href={url()} />}
        </Match>
        <Match when={props.flow.boxKind() === 'waiting'}>
          <Button variant="primary" label={OPEN_PAGE_LABEL} disabled />
        </Match>
      </Switch>
      <Button variant="secondary" label="Not now" action="skip-add-session-sign-in" hidden={props.flow.boxKind() === 'waiting'} onClick={(event) => { if (!isClickOfEarlierPress(event)) props.onSkip(); }} />
      <Button variant="secondary" label="Stop" action="stop-add-session-sign-in" hidden={props.flow.boxKind() !== 'waiting'} disabled={props.flow.isInFlight('stop')} onClick={() => props.flow.stop()} />
    </div>
  );
}

function SignInPaste(props: { flow: SignInFlow }): JSX.Element {
  return (
    <div class="add-session-sign-in-paste" hidden={props.flow.boxKind() !== 'waiting'}>
      <label class="add-session-sign-in-text" id={PASTE_LABEL_ID} for="add-session-sign-in-paste">On another device? The page ends on an address that does not load. Copy it and paste it here.</label>
      <TextInput
        id="add-session-sign-in-paste"
        labelledBy={PASTE_LABEL_ID}
        placeholder="http://127.0.0.1/..."
        spellcheck={false}
        value={props.flow.pastedAddress()}
        disabled={!props.flow.takesPaste()}
        onInput={props.flow.setPastedAddress}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.isComposing) return;
          event.preventDefault();
          props.flow.send();
        }}
      />
      <Button variant="secondary" label="Send" action="send-add-session-sign-in" disabled={!props.flow.canSend()} onClick={() => props.flow.send()} />
    </div>
  );
}

export function SignInSlot(props: SignInSlotProps): JSX.Element {
  const flow = createSignInFlow(() => props.box);
  return (
    <section
      ref={(element) => { props.panelRef(element); }}
      class="add-session-list add-session-sign-in"
      id="add-session-sign-in-box"
      tabindex={-1}
      aria-labelledby={HEADING_ID}
      data-state={flow.boxKind()}
    >
      <h3 class="add-session-sign-in-heading" id={HEADING_ID}>{flow.texts().heading}</h3>
      <p class="add-session-sign-in-text">{flow.texts().body}</p>
      <SignInActions flow={flow} onSkip={props.onSkip} />
      <ActionStatusLine class="add-session-sign-in-status" tone={flow.texts().statusTone} text={flow.texts().statusText} />
      <SignInPaste flow={flow} />
    </section>
  );
}
