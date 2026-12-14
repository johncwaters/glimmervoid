import { RESTARTABLE_STATES, STATES } from '#shared/states.ts';
import { sessionUIs } from '../session-card/card-registry.ts';
import type { SessionUi } from '../session-card/card-registry.ts';
import { hasNoTerminal } from '../session-card/terminal-data-socket.ts';
import { isInputHeldForWakeCheck } from '../session-card/terminal-input.ts';
import type { Dictation, DictationEvents, DictationTrouble, SpeechPackOutcome } from './gesture-types.ts';

const PACK_CHECK_LIMIT_MS = 5000;
const PACK_STATUS_LIMIT_MS = 1000;
const LAST_RESULTS_LIMIT_MS = 2000;
const PROMPT_LINK_LIMIT_MS = 3000;
const PROMPT_LINK_CHECK_MS = 50;
const NOT_READY_STATES = [STATES.DORMANT, STATES.STARTING, STATES.INITIALIZING];
const PASSING_TROUBLES: readonly (DictationTrouble | null)[] = ['terminal-reconnecting', 'session-starting'];

const TROUBLE_BY_SPEECH_ERROR: Partial<Record<SpeechRecognitionErrorCode, DictationTrouble>> = {
  'service-not-allowed': 'pack-missing',
  'language-not-supported': 'pack-missing',
  'not-allowed': 'microphone-blocked',
};

function findOnDeviceRecognition(): SpeechRecognitionConstructor | null {
  const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
  if (!Recognition) return null;
  return 'processLocally' in new Recognition() ? Recognition : null;
}

function createOnDeviceRecognition(Recognition: SpeechRecognitionConstructor): SpeechRecognition {
  return Object.assign(new Recognition(), {
    processLocally: true,
    continuous: true,
    interimResults: true,
    lang: navigator.language,
  });
}

function toSinglePromptLine(text: string): string {
  return text.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
}

function transcriptOf(results: SpeechRecognitionResultList): string {
  return toSinglePromptLine(Array.from(results, (spokenPhrase) => spokenPhrase[0]?.transcript ?? '').join(' '));
}

function findPromptTrouble(ui: SessionUi | undefined): DictationTrouble | null {
  if (!ui || hasNoTerminal(ui) || RESTARTABLE_STATES.some((state) => state === ui.currentState)) return 'session-gone';
  if (NOT_READY_STATES.some((state) => state === ui.currentState)) return 'session-starting';
  if (ui.currentState === STATES.WAITING) return 'session-asking';
  return !ui.term || ui.dataWs?.readyState !== WebSocket.OPEN || isInputHeldForWakeCheck ? 'terminal-reconnecting' : null;
}

export async function typeIntoPrompt(sessionId: string, text: string, isStillWanted: () => boolean): Promise<DictationTrouble | null> {
  const giveUpAtMs = performance.now() + PROMPT_LINK_LIMIT_MS;
  while (PASSING_TROUBLES.includes(findPromptTrouble(sessionUIs.get(sessionId))) && performance.now() < giveUpAtMs) {
    await new Promise((resolve) => { setTimeout(resolve, PROMPT_LINK_CHECK_MS); });
  }
  if (!isStillWanted()) return null;
  const ui = sessionUIs.get(sessionId);
  const trouble = findPromptTrouble(ui);
  if (trouble) return trouble;
  ui?._resetSoftKeyboardBuffer?.();
  ui?.term?.paste(text);
  return null;
}

export async function installSpeechPack(): Promise<SpeechPackOutcome> {
  const Recognition = findOnDeviceRecognition();
  if (!Recognition) return 'unsupported';
  try {
    if (await Recognition.install({ langs: [navigator.language], processLocally: true })) return 'ready';
    return await readPackStatus(Recognition) === 'unavailable' ? 'language-unsupported' : 'failed';
  } catch {
    return 'failed';
  }
}

function readPackStatus(Recognition: SpeechRecognitionConstructor) {
  return Promise.race([
    Recognition.available({ langs: [navigator.language], processLocally: true }).catch(() => null),
    new Promise<null>((resolve) => { setTimeout(() => resolve(null), PACK_STATUS_LIMIT_MS); }),
  ]);
}

async function findPackTrouble(Recognition: SpeechRecognitionConstructor): Promise<DictationTrouble> {
  const packStatus = await readPackStatus(Recognition);
  if (packStatus === 'unavailable') return 'language-unsupported';
  return packStatus === 'downloading' ? 'pack-downloading' : 'pack-missing';
}

export function startDictation(sessionId: string, events: DictationEvents): Dictation {
  let recognition: SpeechRecognition | null = null;
  let transcript = '';
  let phase: 'preparing' | 'listening' | 'finishing' | 'ended' = 'preparing';
  let limitTimer: ReturnType<typeof setTimeout> | undefined;

  const hasEnded = () => phase === 'ended';

  function end(trouble: DictationTrouble | null) {
    if (hasEnded()) return;
    phase = 'ended';
    clearTimeout(limitTimer);
    recognition?.abort();
    events.ended({ trouble, transcript });
  }

  function finish() {
    if (phase === 'preparing') { end(null); return; }
    if (phase !== 'listening') return;
    phase = 'finishing';
    limitTimer = setTimeout(() => end(null), LAST_RESULTS_LIMIT_MS);
    recognition?.stop();
  }

  function listen(Recognition: SpeechRecognitionConstructor) {
    phase = 'listening';
    recognition = createOnDeviceRecognition(Recognition);
    recognition.onresult = ({ results }) => {
      if (hasEnded()) return;
      transcript = transcriptOf(results);
      events.heard(transcript);
    };
    recognition.onerror = ({ error }) => {
      if (error === 'no-speech') { finish(); return; }
      end(TROUBLE_BY_SPEECH_ERROR[error] ?? 'speech-failed');
    };
    recognition.onend = () => end(null);
    try {
      recognition.start();
    } catch {
      end('speech-failed');
    }
  }

  async function begin() {
    if (hasEnded()) return;
    const Recognition = findOnDeviceRecognition();
    if (!Recognition) { end('unsupported'); return; }
    const troubleBeforeInstall = findPromptTrouble(sessionUIs.get(sessionId));
    if (troubleBeforeInstall) { end(troubleBeforeInstall); return; }

    const packOutcome = await Promise.race([
      installSpeechPack(),
      new Promise<'failed'>((resolve) => { limitTimer = setTimeout(() => resolve('failed'), PACK_CHECK_LIMIT_MS); }),
    ]);
    clearTimeout(limitTimer);
    if (hasEnded()) return;
    if (packOutcome !== 'ready') { end(await findPackTrouble(Recognition)); return; }

    const troubleBeforeListening = findPromptTrouble(sessionUIs.get(sessionId));
    if (troubleBeforeListening) { end(troubleBeforeListening); return; }
    listen(Recognition);
  }

  queueMicrotask(() => { void begin(); });
  return { finish, discard: () => end(null) };
}
