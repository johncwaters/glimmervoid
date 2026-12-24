import { PAGE_TOKEN_HEADER } from '#shared/contracts/machines.ts';
import { SPEECH_INSTALL_ROUTE, SPEECH_LANGUAGE_HEADER, SPEECH_STATUS_ROUTE, SPEECH_TRANSCRIBE_ROUTE, SpeechEngineStatus, SpeechTranscribeReply } from '#shared/contracts/speech.ts';
import { serverUrl } from '../server-url.ts';
import { loadPageToken } from '../ws-token.ts';

async function postToSpeech(route: string, body?: Blob, headers: Record<string, string> = {}): Promise<unknown> {
  try {
    const token = await loadPageToken();
    const response = await fetch(serverUrl(route), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { [PAGE_TOKEN_HEADER]: token, ...headers },
      body,
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function askForStatus(route: string): Promise<SpeechEngineStatus | null> {
  const parsed = SpeechEngineStatus.safeParse(await postToSpeech(route));
  return parsed.success ? parsed.data : null;
}

export function readSpeechEngineStatus(): Promise<SpeechEngineStatus | null> {
  return askForStatus(SPEECH_STATUS_ROUTE);
}

export function startSpeechEngineInstall(): Promise<SpeechEngineStatus | null> {
  return askForStatus(SPEECH_INSTALL_ROUTE);
}

export async function transcribePhrase(wav: Blob): Promise<SpeechTranscribeReply | null> {
  const spokenLanguage = navigator.language.split('-')[0] ?? '';
  const parsed = SpeechTranscribeReply.safeParse(await postToSpeech(SPEECH_TRANSCRIBE_ROUTE, wav, { 'content-type': 'audio/wav', [SPEECH_LANGUAGE_HEADER]: spokenLanguage }));
  return parsed.success ? parsed.data : null;
}
