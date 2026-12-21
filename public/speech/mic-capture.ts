import pcmTapWorkletUrl from './pcm-tap-worklet.ts?worker&url';
import { createPhraseCutter, createSpeechRateConverter, encodeSpeechWav, joinSamples } from './phrase-core.ts';

type MicTrouble = 'microphone-blocked' | 'microphone-missing';

interface OpenMicrophone {
  close(): Promise<void>;
}

export interface PhraseListener {
  stop(): Promise<void>;
}

export const isMicTrouble = (opened: OpenMicrophone | PhraseListener | Blob | MicTrouble): opened is MicTrouble => typeof opened === 'string';

async function openMicrophone(hearSamples: (speechRateSamples: Float32Array) => void): Promise<OpenMicrophone | MicTrouble> {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false });
  } catch (error) {
    return error instanceof DOMException && error.name === 'NotAllowedError' ? 'microphone-blocked' : 'microphone-missing';
  }
  const audioContext = new AudioContext();
  const close = async () => {
    for (const track of stream.getTracks()) track.stop();
    await audioContext.close().catch(() => undefined);
  };
  try {
    await audioContext.audioWorklet.addModule(pcmTapWorkletUrl);
    const tap = new AudioWorkletNode(audioContext, 'pcm-tap', { numberOfInputs: 1, numberOfOutputs: 0 });
    const toSpeechRate = createSpeechRateConverter(audioContext.sampleRate);
    tap.port.onmessage = ({ data: samples }: MessageEvent<Float32Array>) => { hearSamples(toSpeechRate(samples)); };
    audioContext.createMediaStreamSource(stream).connect(tap);
    await audioContext.resume();
  } catch {
    await close();
    return 'microphone-missing';
  }
  return { close };
}

export async function listenForPhrases(hearPhrase: (wav: Blob) => void): Promise<PhraseListener | MicTrouble> {
  const cutter = createPhraseCutter();
  const sendPhrase = (phrase: Float32Array | null) => {
    if (phrase) hearPhrase(new Blob([encodeSpeechWav(phrase)], { type: 'audio/wav' }));
  };
  const microphone = await openMicrophone((samples) => { sendPhrase(cutter.push(samples)); });
  if (isMicTrouble(microphone)) return microphone;
  return {
    stop: async () => {
      await microphone.close();
      sendPhrase(cutter.flush());
    },
  };
}

export async function recordSpeechSample(durationMs: number): Promise<Blob | MicTrouble> {
  const chunks: Float32Array[] = [];
  const microphone = await openMicrophone((samples) => { chunks.push(samples); });
  if (isMicTrouble(microphone)) return microphone;
  await new Promise((resolve) => { setTimeout(resolve, durationMs); });
  await microphone.close();
  return new Blob([encodeSpeechWav(joinSamples(chunks))], { type: 'audio/wav' });
}
