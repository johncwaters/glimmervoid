import { Show, createMemo, flush } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { queryTag } from '../dom-helpers.ts';
import { globalBoardToggle, toggleGlobalBoard } from '../focus-view/focus-view.ts';
import { mountMuteButton } from '../mute-button.ts';
import {
  BOARDS_ICON_PATH,
  HELP_ICON_PATH,
  MUSIC_NOTE_ICON_PATH,
  TERMINAL_ICON_PATH,
  createLineIcon,
} from '../svg-dom.ts';
import { ActionMenu } from '../ui/ActionMenu.tsx';
import { OutlineIconButton } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import {
  railShellControlView,
  railShellMenuOpen,
  setRailShellMenuOpen,
  startRailShellOption,
} from './rail-shell.ts';
import type { RailShellControlView } from './rail-shell.ts';
import { openSettings } from './view-tabs.ts';

const muteState = createSyncedSignal<'idle' | 'off'>('idle');

let btnHelp!: HTMLButtonElement;
let btnMute!: HTMLButtonElement;

function RailShellControl(props: { view: RailShellControlView; isMenuOpen: boolean }): JSX.Element {
  const menuItems = createMemo(() => props.view.deviceOptions.map((option) => ({
    key: option.key,
    label: option.label,
    detail: option.detail,
    disabled: option.disabled,
    action: `open-new-terminal-${option.key}`,
    onSelect: () => { startRailShellOption(option); },
  })));
  return (
    <Show
      when={props.view.hasMachines}
      fallback={(
        <OutlineIconButton
          label={props.view.buttonLabel}
          icon={createLineIcon(TERMINAL_ICON_PATH, '1.6')}
          action="open-new-terminal"
          states={['idle']}
          onClick={() => { startRailShellOption(props.view.homeOption); }}
        />
      )}
    >
      <ActionMenu
        label={props.view.buttonLabel}
        menuLabel="Open terminal on machine"
        action="open-new-terminal"
        triggerVariant="outline-icon"
        icon={createLineIcon(TERMINAL_ICON_PATH, '1.6')}
        menuClass="popup-menu rail-shell-menu"
        itemClass="popup-menu-item"
        items={menuItems()}
        open={props.isMenuOpen}
        onOpenChange={setRailShellMenuOpen}
      />
    </Show>
  );
}

function RailControls(props: { muteState: 'idle' | 'off'; shellView: RailShellControlView; isShellMenuOpen: boolean }): JSX.Element {
  return (
    <>
      <OutlineIconButton
        label="Board"
        icon={createLineIcon(BOARDS_ICON_PATH, '1.6')}
        action="toggle-board"
        states={['idle', 'pressed']}
        state={globalBoardToggle.read()}
        onClick={() => { void toggleGlobalBoard(); }}
      />
      <RailShellControl view={props.shellView} isMenuOpen={props.isShellMenuOpen} />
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
    () => (
      <RailControls
        muteState={muteState.read()}
        shellView={railShellControlView.read()}
        isShellMenuOpen={railShellMenuOpen.read()}
      />
    ),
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

export { btnHelp, btnMute, mountRailControls };
