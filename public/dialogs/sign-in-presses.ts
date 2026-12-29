import { createSignal } from 'solid-js';
import { errorMessage } from '#shared/text.ts';

export type SignInPress = 'start' | 'stop' | 'submit';
export type SignInRequest = () => Promise<string | null>;

export function createSignInPresses() {
  const [pressesInFlight, setPressesInFlight] = createSignal<readonly SignInPress[]>([]);
  const [failureText, setFailureText] = createSignal('');

  const run = (press: SignInPress, request: SignInRequest, onAnswered: (failure: string | null) => void = () => {}): void => {
    setPressesInFlight((presses) => [...presses, press]);
    setFailureText('');
    const settle = (failure: string | null): void => {
      setFailureText(failure ?? '');
      setPressesInFlight((presses) => presses.filter((pressed) => pressed !== press));
      onAnswered(failure);
    };
    request().then(settle, (reason: unknown) => settle(errorMessage(reason)));
  };

  return {
    run,
    failureText,
    forgetFailure: () => { setFailureText(''); },
    isInFlight: (press: SignInPress) => pressesInFlight().includes(press),
    latestInFlight: () => pressesInFlight().at(-1) ?? null,
  };
}
