import { SPEECH_INSTALL_ROUTE, SPEECH_STATUS_ROUTE, SpeechEngineStatus } from '#shared/contracts/speech.ts';
import { loadPageToken } from '../ws-token.ts';

async function postToSpeech(route: string, body?: Blob, headers: Record<string, string> = {}): Promise<unknown> {
  try {
    const token = await loadPageToken();
    const response = await fetch(route, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'x-glimmervoid-page-token': token, ...headers },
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
