import { createMemo, onSettled } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SettingsSetting } from '#shared/settings/registry.ts';
import { buildShortcutKeys, SHORTCUT_PLATFORM } from '../shortcuts.ts';
import { recordNextAttentionKey, shortcutChord } from '../shortcuts-core.ts';
import { Button } from '../ui/Button.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { commitSetting, setFieldError } from './settings-save.ts';
import { storedValue } from './settings-panel-state.ts';

export function SettingsShortcutKeyControl(props: { setting: SettingsSetting; version: () => number }): JSX.Element {
  const isRecording = createSyncedSignal(false);
  const chord = createMemo(() => {
    props.version();
    return buildShortcutKeys(shortcutChord('next-attention', SHORTCUT_PLATFORM, String(storedValue(props.setting))));
  });
  let wrapper: HTMLDivElement | undefined;
  let recordButton: HTMLButtonElement | undefined;
  const listeners = new AbortController();
  const stopRecording = (): void => {
    window.removeEventListener('keydown', onRecordingKeydown, true);
    window.removeEventListener('pointerdown', onLeavingRow, true);
    window.removeEventListener('focusin', onLeavingRow, true);
    isRecording.update(() => false);
  };
  const onLeavingRow = (event: Event): void => {
    if (event.target instanceof Node && wrapper?.contains(event.target)) return;
    stopRecording();
  };
  const onRecordingKeydown = (event: KeyboardEvent): void => {
    if (!recordButton?.isConnected || !recordButton.checkVisibility()) {
      stopRecording();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    const outcome = recordNextAttentionKey(event, SHORTCUT_PLATFORM);
    if (outcome.kind === 'ignored') return;
    if (outcome.kind === 'refused') {
      setFieldError(props.setting, outcome.reason);
      return;
    }
    stopRecording();
    setFieldError(props.setting, null);
    recordButton.disabled = false;
    recordButton.focus();
    if (outcome.kind === 'recorded') commitSetting(props.setting, outcome.keyCode);
  };
  const startRecording = (): void => {
    setFieldError(props.setting, null);
    isRecording.update(() => true);
    window.addEventListener('keydown', onRecordingKeydown, { capture: true, signal: listeners.signal });
    window.addEventListener('pointerdown', onLeavingRow, { capture: true, signal: listeners.signal });
    window.addEventListener('focusin', onLeavingRow, { capture: true, signal: listeners.signal });
  };
  onSettled(() => () => listeners.abort());
  return (
    <div class="settings-view-shortcut-key" ref={(element) => { wrapper = element; }}>
      {chord()}
      <Button variant="secondary" label="Record" action="record-shortcut-key" disabled={isRecording.read()} onClick={startRecording} ref={(element) => { recordButton = element; }} />
      <span class="settings-view-shortcut-key-prompt" role="status">{isRecording.read() ? 'Press the new shortcut, or Esc to cancel.' : ''}</span>
    </div>
  );
}
