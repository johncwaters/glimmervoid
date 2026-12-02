import { Show, createSignal } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { AgentLoginStatus } from '#shared/contracts/control-messages.ts';
import { ActionStatusLine } from '../ui/ActionStatusLine.tsx';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import type { createSyncedSignal } from '../ui/store-signal.ts';
import { TextInput } from '../ui/TextInput.tsx';

type SyncedSignal<Value> = ReturnType<typeof createSyncedSignal<Value>>;

export type SignInLogin = Pick<AgentLoginStatus, 'state' | 'verificationUrl' | 'userCode' | 'needsPastedCode'>;

export interface AgentSignInView {
  summary: string;
  login: SignInLogin | null;
}

type SignInRequest = () => Promise<string | null>;

interface AgentSignInActions {
  start: SignInRequest;
  cancel: SignInRequest;
  submitCode: (code: string) => Promise<string | null>;
  close: () => void;
}

interface AgentSignInDialogProps {
  titleId: string;
  title: string;
  intro: string;
  hidesStartWhenSignedIn: boolean;
  view: SyncedSignal<AgentSignInView>;
  actions: AgentSignInActions;
}

type SignInPress = 'start' | 'stop' | 'submit';

const PASTE_LABEL_ID = 'agent-connect-paste-label';

const BUSY_TEXT_BY_PRESS: Readonly<Record<SignInPress, string>> = {
  start: 'Starting the sign-in.',
  stop: 'Stopping the sign-in.',
  submit: 'Sending the code.',
};

function AgentSignInDialog(props: AgentSignInDialogProps): JSX.Element {
  const [pressesInFlight, setPressesInFlight] = createSignal<readonly SignInPress[]>([]);
  const [failureText, setFailureText] = createSignal('');
  let pasteInput: HTMLInputElement | undefined;
  const login = () => props.view.read().login;
  const isConnecting = () => login()?.state === 'connecting';
  const showsStart = () => !isConnecting() && !(props.hidesStartWhenSignedIn && login()?.state === 'signed-in');
  const verificationUrl = () => (isConnecting() ? login()?.verificationUrl ?? null : null);
  const needsPastedCode = () => isConnecting() && login()?.needsPastedCode === true;
  const latestPressInFlight = () => pressesInFlight().at(-1) ?? null;
  const isInFlight = (press: SignInPress) => pressesInFlight().includes(press);
  const statusTone = () => (latestPressInFlight() !== null ? 'busy' : (failureText() ? 'error' : null));
  const statusText = () => {
    const press = latestPressInFlight();
    return press === null ? failureText() : BUSY_TEXT_BY_PRESS[press];
  };

  const run = async (press: SignInPress, request: SignInRequest): Promise<void> => {
    setPressesInFlight((presses) => [...presses, press]);
    setFailureText('');
    const error = await request();
    setFailureText(error ?? '');
    setPressesInFlight((presses) => presses.filter((pressed) => pressed !== press));
  };

  const submitCode = (): void => {
    if (!pasteInput || isInFlight('submit')) return;
    const code = pasteInput.value;
    pasteInput.value = '';
    void run('submit', () => props.actions.submitCode(code));
  };

  return (
    <>
      <h2 class="dialog-title" id={props.titleId}>{props.title}</h2>
      <p class="dialog-hint" id="agent-connect-intro">{props.intro}</p>
      <p class="dialog-label" id="agent-connect-state" role="status">{props.view.read().summary}</p>
      <Show when={verificationUrl() !== null || needsPastedCode()}>
        <div class="dialog-label" id="agent-connect-steps">
          <Show when={verificationUrl()}>
            {(url) => (
              <>
                <span>
                  1. Open <a class="dialog-link" id="agent-connect-link" href={url()} target="_blank" rel="noopener noreferrer">{url()}</a> and sign in.
                </span>
                <Show when={login()?.userCode}>
                  {(userCode) => <span id="agent-connect-code-row">2. Enter this code there: <code id="agent-connect-code">{userCode()}</code></span>}
                </Show>
              </>
            )}
          </Show>
          <Show when={needsPastedCode()}>
            <span class="dialog-label" id={PASTE_LABEL_ID}>2. Paste the code the page shows</span>
            <TextInput
              id="agent-connect-paste"
              labelledBy={PASTE_LABEL_ID}
              spellcheck={false}
              ref={(element) => { pasteInput = element; }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                submitCode();
              }}
            />
          </Show>
        </div>
      </Show>
      <div class="dialog-actions">
        <ActionStatusLine tone={statusTone()} text={statusText()} class="agent-connect-status" />
        <Button variant="secondary" label="Close" action="close-agent-sign-in" onClick={() => props.actions.close()} />
        <Show when={isConnecting()}>
          <Button variant="secondary" label="Stop sign-in" action="stop-agent-sign-in" disabled={isInFlight('stop')} onClick={() => { void run('stop', props.actions.cancel); }} />
        </Show>
        <Show when={needsPastedCode()}>
          <Button variant="primary" label="Submit code" action="submit-agent-sign-in-code" disabled={isInFlight('submit')} onClick={submitCode} />
        </Show>
        <Show when={showsStart()}>
          <Button variant="primary" label="Start sign-in" action="start-agent-sign-in" disabled={isInFlight('start')} onClick={() => { void run('start', props.actions.start); }} />
        </Show>
      </div>
    </>
  );
}

export function mountAgentSignInDialog(host: HTMLElement, props: AgentSignInDialogProps): void {
  mountIsland(host, () => <AgentSignInDialog {...props} />);
}
