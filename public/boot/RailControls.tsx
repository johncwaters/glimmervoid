import { flush, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { sessionNameBase } from '../add-session-core.ts';
import { queryTag } from '../dom-helpers.ts';
import { isEmbedded } from '../embed/embed-frame.ts';
import { globalBoardToggle, toggleGlobalBoard } from '../focus-view/focus-view.ts';
import { mountCelebrationTray } from '../merge-celebration.ts';
import { mountMuteButton } from '../mute-button.ts';
import { revealAddedSession } from '../session-actions.ts';
import { SHELL_AGENT_ID } from '../session-card/agent-core.ts';
import { suggestSessionName } from '../session-card/naming.ts';
import addSessionAction from '../state/actions/add-session.ts';
import {
  BOARDS_ICON_PATH,
  HELP_ICON_PATH,
  MUSIC_NOTE_ICON_PATH,
  TERMINAL_ICON_PATH,
  TROPHY_ICON_PATH,
  createLineIcon,
} from '../svg-dom.ts';
import { OutlineIconButton } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { openSettings } from './view-tabs.ts';

const muteState = createSyncedSignal<'idle' | 'off'>('idle');
const celebrationState = createSyncedSignal<'idle' | 'attention'>('idle');

let btnHelp!: HTMLButtonElement;
let btnMute!: HTMLButtonElement;

async function openNewTerminal(): Promise<void> {
  const addAttempt = await addSessionAction({
    name: suggestSessionName(sessionNameBase(SHELL_AGENT_ID)),
    path: '',
    agent: SHELL_AGENT_ID,
    failureWords: 'quick-add',
  });
  if (addAttempt.ok && addAttempt.reply.type === 'add-session-result' && addAttempt.reply.ok) {
    revealAddedSession(addAttempt.reply.sessionId);
  }
}

function RailControls(props: { muteState: 'idle' | 'off' }): JSX.Element {
  return (
    <>
      <Show when={!isEmbedded()}>
        <OutlineIconButton
          label="Board"
          icon={createLineIcon(BOARDS_ICON_PATH, '1.6')}
          action="toggle-board"
          states={['idle', 'pressed']}
          state={globalBoardToggle.read()}
          onClick={() => { void toggleGlobalBoard(); }}
        />
      </Show>
      <OutlineIconButton
        label="New terminal"
        icon={createLineIcon(TERMINAL_ICON_PATH, '1.6')}
        action="open-new-terminal"
        states={['idle']}
        onClick={() => { void openNewTerminal(); }}
      />
      <OutlineIconButton
        label="Help"
        icon={createLineIcon(HELP_ICON_PATH, '1.6')}
        action="open-shortcuts-help"
        states={['idle']}
        onClick={() => openSettings('browser-shortcuts')}
        ref={(element) => { btnHelp = element; }}
      />
      <OutlineIconButton
        label="Mute alerts"
        icon={createLineIcon(MUSIC_NOTE_ICON_PATH, '1.6')}
        action="toggle-mute"
        states={['idle', 'off']}
        state={props.muteState}
        ref={(element) => { btnMute = element; }}
      />
    </>
  );
}

function mountRailControls(): void {
  mountIsland(
    queryTag(document, '#rail-tools', 'div'),
    () => <RailControls muteState={muteState.read()} />,
    { lifecycleHost: document.documentElement },
  );
  mountMuteButton({
    element: btnMute,
    setState: (state) => {
      muteState.update(state);
      flush();
    },
  });
}

function mountRailTrays(): void {
  const celebrationTray = queryTag(document, '#celebration-tray', 'div');
  const celebrationTrayCount = queryTag(document, '#celebration-tray-count', 'span');
  let btnCelebrations!: HTMLButtonElement;
  mountIsland(
    celebrationTray,
    () => (
      <>
        <OutlineIconButton
          label="Play queued merge celebrations"
          icon={createLineIcon(TROPHY_ICON_PATH, '1.6')}
          action="play-celebrations"
          states={['idle', 'attention']}
          state={celebrationState.read()}
          ref={(element) => { btnCelebrations = element; }}
        />
        {celebrationTrayCount}
      </>
    ),
    { lifecycleHost: document.documentElement },
  );
  mountCelebrationTray(
    celebrationTray,
    {
      element: btnCelebrations,
      setState: (state) => {
        celebrationState.update(state);
        flush();
      },
    },
    celebrationTrayCount,
  );
}

export { btnHelp, btnMute, mountRailControls, mountRailTrays };
