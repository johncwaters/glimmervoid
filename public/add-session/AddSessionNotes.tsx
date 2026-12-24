import { Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ErrorLine } from '../ui/ActionStatusLine.tsx';
import { Message } from '../ui/Message.tsx';
import type { addSessionDisplayOf, createInitialAddSessionState } from './add-session-picker-core.ts';

interface AddSessionNotesProps {
  state: Pick<ReturnType<typeof createInitialAddSessionState>, 'agentWarning' | 'settingsWarning' | 'errorText'>;
  display: Pick<ReturnType<typeof addSessionDisplayOf>, 'signInHintHidden' | 'signInHintText' | 'unprotectedHintHidden' | 'unprotectedHintText'>;
  isMachineReady: boolean;
}

export function AddSessionNotes(props: AddSessionNotesProps): JSX.Element {
  return (
    <>
      <Show when={props.isMachineReady && props.state.agentWarning}>
        {(warning) => <Message tone="warning" text={warning().text} id={warning().id ?? undefined} />}
      </Show>
      <Show when={props.isMachineReady && props.state.settingsWarning}>
        {(warning) => <Message tone="warning" text={warning()} />}
      </Show>
      <div class="add-session-message">
        <ErrorLine id="add-session-error" text={props.state.errorText} />
        <p class="dialog-hint" id="add-session-sign-in" role="status" hidden={props.display.signInHintHidden}>
          {props.display.signInHintText}
        </p>
        <p class="dialog-hint" id="add-session-unprotected" hidden={props.display.unprotectedHintHidden}>
          {props.display.unprotectedHintText}
        </p>
      </div>
    </>
  );
}
