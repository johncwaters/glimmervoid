import { onCleanup } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SpeechEngineStatus } from '#shared/contracts/speech.ts';
import { readSpeechEngineStatus, startSpeechEngineInstall } from '../speech/speech-client.ts';
import { onSettingsPayloadChanged } from '../state/collections/settings.ts';
import { Button } from '../ui/Button.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { speechEngineLineOf } from './settings-view-core.ts';

const INSTALL_CHECK_MS = 500;
const UNREACHABLE_CHECK_MS = 3000;

export function SettingsSpeechEngine(): JSX.Element {
  const status = createSyncedSignal<SpeechEngineStatus | null>(null);
  const hasAnswered = createSyncedSignal(false);
  let isShown = true;
  let newestAsk = 0;

  const follow = async (ask: () => Promise<SpeechEngineStatus | null>): Promise<void> => {
    newestAsk += 1;
    const thisAsk = newestAsk;
    let answer = await ask();
    let isInstalling = false;
    while (isShown && thisAsk === newestAsk) {
      const shownAnswer = answer;
      if (shownAnswer !== null || !isInstalling) status.update(() => shownAnswer);
      hasAnswered.update(() => true);
      isInstalling = answer === null ? isInstalling : answer.phase === 'installing';
      if (!isInstalling) return;
      await new Promise((resolve) => { setTimeout(resolve, answer === null ? UNREACHABLE_CHECK_MS : INSTALL_CHECK_MS); });
      answer = await readSpeechEngineStatus();
    }
  };

  void follow(readSpeechEngineStatus);
  const stopFollowingSettings = onSettingsPayloadChanged(() => { void follow(readSpeechEngineStatus); });
  onCleanup(() => {
    isShown = false;
    stopFollowingSettings();
  });

  const canInstall = () => status.read()?.phase === 'missing' || status.read()?.phase === 'failed';
  return (
    <div class="settings-telegram-test">
      <Button variant="secondary" label="Install" action="install-speech-engine" disabled={!canInstall()} onClick={() => { void follow(startSpeechEngineInstall); }} />
      <p class="text-meta text-text-muted" role="status">{hasAnswered.read() ? speechEngineLineOf(status.read()) : ''}</p>
    </div>
  );
}
