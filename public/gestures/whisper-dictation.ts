import { isMicTrouble, listenForPhrases } from '../speech/mic-capture.ts';
import type { PhraseListener } from '../speech/mic-capture.ts';
import { readSpeechEngineStatus, transcribePhrase } from '../speech/speech-client.ts';
import type { Dictation, DictationEvents, DictationTrouble } from './gesture-types.ts';

const FAILED_PHRASES_BEFORE_GIVING_UP = 2;

interface WhisperDictationTarget {
  findTargetTrouble(): DictationTrouble | null;
  toPromptLine(text: string): string;
}

async function findEngineTrouble(): Promise<DictationTrouble | null> {
  const status = await readSpeechEngineStatus();
  if (status === null) return 'engine-failed';
  return status.phase === 'ready' ? null : 'engine-missing';
}

export function startWhisperDictation({ findTargetTrouble, toPromptLine }: WhisperDictationTarget, events: DictationEvents): Dictation {
  let transcript = '';
  let phase: 'preparing' | 'listening' | 'finishing' | 'ended' = 'preparing';
  let listener: PhraseListener | null = null;
  let lastPhraseHeard: Promise<void> = Promise.resolve();
  let failedPhrasesInARow = 0;

  const hasEnded = () => phase === 'ended';

  function end(trouble: DictationTrouble | null) {
    if (hasEnded()) return;
    phase = 'ended';
    void listener?.stop();
    events.ended({ trouble, transcript });
  }

  async function hearPhrase(wav: Blob) {
    if (hasEnded()) return;
    const reply = await transcribePhrase(wav);
    if (hasEnded()) return;
    if (reply !== null && 'trouble' in reply && reply.trouble === 'not-installed') { end('engine-missing'); return; }
    if (reply === null || 'trouble' in reply) {
      failedPhrasesInARow += 1;
      if (failedPhrasesInARow >= FAILED_PHRASES_BEFORE_GIVING_UP) end('engine-failed');
      return;
    }
    failedPhrasesInARow = 0;
    if (reply.text === '') return;
    transcript = toPromptLine(`${transcript} ${reply.text}`);
    events.heard(transcript);
  }

  async function finish() {
    if (phase === 'preparing') { end(null); return; }
    if (phase !== 'listening') return;
    phase = 'finishing';
    await listener?.stop();
    await lastPhraseHeard;
    end(null);
  }

  async function begin() {
    const troubleBeforeEngineCheck = findTargetTrouble();
    if (troubleBeforeEngineCheck) { end(troubleBeforeEngineCheck); return; }
    const engineTrouble = await findEngineTrouble();
    if (hasEnded()) return;
    if (engineTrouble) { end(engineTrouble); return; }
    const opened = await listenForPhrases((wav) => { lastPhraseHeard = lastPhraseHeard.then(() => hearPhrase(wav)); });
    if (isMicTrouble(opened)) { end(opened); return; }
    if (hasEnded()) { void opened.stop(); return; }
    const troubleBeforeListening = findTargetTrouble();
    listener = opened;
    if (troubleBeforeListening) { end(troubleBeforeListening); return; }
    phase = 'listening';
  }

  queueMicrotask(() => { void begin(); });
  return { finish: () => { void finish(); }, discard: () => end(null) };
}
