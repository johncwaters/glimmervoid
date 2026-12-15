import { onCleanup } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { SpeechEngineStatus } from '#shared/contracts/speech.ts';
import { isMicTrouble, recordSpeechSample } from '../speech/mic-capture.ts';
import { readSpeechEngineStatus, startSpeechEngineInstall, transcribePhrase } from '../speech/speech-client.ts';
import { onSettingsPayloadChanged } from '../state/collections/settings.ts';
import { Button } from '../ui/Button.tsx';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { speechEngineLineOf, speechTestLineOf } from './settings-view-core.ts';

const INSTALL_CHECK_MS = 500;
const UNREACHABLE_CHECK_MS = 3000;
const TEST_LISTEN_MS = 4000;

export function SettingsSpeechEngine(): JSX.Element {
  const status = createSyncedSignal<SpeechEngineStatus | null>(null);
  const hasAnswered = createSyncedSignal(false);
  let isShown = true;
  let newestAsk = 0;
  const testLine = createSyncedSignal('');
  const isTesting = createSyncedSignal(false);

  const follow = async (ask: () => Promise<SpeechEngineStatus | null>): Promise<void> => {
    newestAsk += 1;
    testLine.update(() => '');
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

  const runTest = async (): Promise<void> => {
    isTesting.update(() => true);
    testLine.update(() => 'Listening for 4 seconds. Speak now.');
    const sample = await recordSpeechSample(TEST_LISTEN_MS);
    if (isShown && !isMicTrouble(sample)) testLine.update(() => 'Working out what you said.');
    const outcome = isMicTrouble(sample) ? { trouble: sample } : await transcribePhrase(sample);
    if (!isShown) return;
    testLine.update(() => speechTestLineOf(outcome));
    isTesting.update(() => false);
  };

  const shownLine = () => {
    if (testLine.read() !== '') return testLine.read();
    return hasAnswered.read() ? speechEngineLineOf(status.read()) : '';
  };
  const canInstall = () => status.read()?.phase === 'missing' || status.read()?.phase === 'failed';
  return (
    <div class="settings-telegram-test settings-speech-engine">
      <Button variant="secondary" label="Install" action="install-speech-engine" disabled={!canInstall()} onClick={() => { void follow(startSpeechEngineInstall); }} />
      <Button variant="secondary" label="Test" action="test-speech-engine" disabled={status.read()?.phase !== 'ready' || isTesting.read()} onClick={() => { void runTest(); }} />
      <p class="text-meta text-text-muted" role="status">{shownLine()}</p>
    </div>
  );
}
