import {
  ALERT_NEWS,
  DEFAULT_SOUND_ID,
  TONES_BY_SOUND_ID,
  customSoundFileName,
  parseCustomSoundList,
  resolveSoundId as resolveSoundIdAgainst,
  soundOptions as soundOptionsFrom,
} from './alert-sound-core.ts';
import type { AlertNews, SoundOption, ToneSequence } from './alert-sound-core.ts';
import { serverUrl } from './server-url.ts';

const CUSTOM_SOUNDS_PATH = 'custom-sounds';
const CUSTOM_SOUND_VOLUME = 0.24;
const TAKE_VOLUME = 0.2;
const SOUND_WAIT_MS = 1500;
const SOUND_LOAD_TIMEOUT_MS = 30_000;

const TAKE_URLS_BY_SOUND_ID: Readonly<Record<string, Readonly<Record<AlertNews, string>>>> = {
  chime: {
    needsYou: new URL('./alert-sound-takes/chime-needs-you.wav', import.meta.url).href,
    failed: new URL('./alert-sound-takes/chime-failed.wav', import.meta.url).href,
    finished: new URL('./alert-sound-takes/chime-finished.wav', import.meta.url).href,
  },
  'soft-keys': {
    needsYou: new URL('./alert-sound-takes/soft-keys-needs-you.wav', import.meta.url).href,
    failed: new URL('./alert-sound-takes/soft-keys-failed.wav', import.meta.url).href,
    finished: new URL('./alert-sound-takes/soft-keys-finished.wav', import.meta.url).href,
  },
};

let knownCustomSoundNames: readonly string[] | null = null;

export function soundOptions(): SoundOption[] {
  return soundOptionsFrom(knownCustomSoundNames);
}

export function resolveSoundId(soundId: unknown): string {
  return resolveSoundIdAgainst(soundId, knownCustomSoundNames);
}

function customSoundUrl(fileName: string): string {
  return serverUrl(`${CUSTOM_SOUNDS_PATH}/${encodeURIComponent(fileName)}`);
}

export async function loadCustomSounds(): Promise<void> {
  try {
    const response = await fetch(serverUrl(CUSTOM_SOUNDS_PATH), { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) return;
    knownCustomSoundNames = parseCustomSoundList(await response.json());
    const keptCustomSoundUrls = knownCustomSoundNames.map(customSoundUrl).filter((soundUrl) => keptBytesBySoundUrl.has(soundUrl));
    for (const soundUrl of keptCustomSoundUrls) void loadSoundBytes(soundUrl);
  } catch {
  }
}

function openAlertAudioContext() {
  const audioContext = new AudioContext();
  if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
  return audioContext;
}

function closeAfterSeconds(audioContext: AudioContext, seconds: number) {
  setTimeout(() => audioContext.close().catch(() => {}), (seconds + 0.1) * 1000);
}

function playTones(soundId: string) {
  playToneSequence(TONES_BY_SOUND_ID[soundId] ?? TONES_BY_SOUND_ID[DEFAULT_SOUND_ID]);
}

export function playToneSequence(sound: ToneSequence) {
  const audioContext = openAlertAudioContext();
  const master = audioContext.createGain();
  master.gain.value = sound.peakGain;
  master.connect(audioContext.destination);
  const now = audioContext.currentTime;
  let lastEndSeconds = 0;
  for (const tone of sound.tones) {
    const start = now + tone.startSeconds;
    const end = start + tone.durationSeconds;
    const oscillator = audioContext.createOscillator();
    const toneGain = audioContext.createGain();
    oscillator.type = tone.waveform;
    oscillator.frequency.setValueAtTime(tone.frequency, start);
    if (tone.endFrequency) oscillator.frequency.exponentialRampToValueAtTime(tone.endFrequency, end);
    toneGain.gain.setValueAtTime(0.001, start);
    toneGain.gain.exponentialRampToValueAtTime(tone.gain ?? 1, start + 0.01);
    toneGain.gain.exponentialRampToValueAtTime(0.001, end);
    oscillator.connect(toneGain);
    toneGain.connect(master);
    oscillator.start(start);
    oscillator.stop(end);
    lastEndSeconds = Math.max(lastEndSeconds, tone.startSeconds + tone.durationSeconds);
  }
  closeAfterSeconds(audioContext, lastEndSeconds);
}

interface SoundFile {
  soundUrl: string;
  gain: number;
}

const keptBytesBySoundUrl = new Map<string, ArrayBuffer>();
const loadingBytesBySoundUrl = new Map<string, Promise<ArrayBuffer | null>>();

async function fetchSoundBytes(soundUrl: string): Promise<ArrayBuffer | null> {
  try {
    const response = await fetch(soundUrl, { credentials: 'same-origin', priority: 'low', signal: AbortSignal.timeout(SOUND_LOAD_TIMEOUT_MS) });
    if (!response.ok) return null;
    const soundBytes = await response.arrayBuffer();
    keptBytesBySoundUrl.set(soundUrl, soundBytes);
    return soundBytes;
  } catch {
    return null;
  }
}

function loadSoundBytes(soundUrl: string): Promise<ArrayBuffer | null> {
  const alreadyLoading = loadingBytesBySoundUrl.get(soundUrl);
  if (alreadyLoading) return alreadyLoading;
  const loading = fetchSoundBytes(soundUrl).finally(() => {
    if (loadingBytesBySoundUrl.get(soundUrl) === loading) loadingBytesBySoundUrl.delete(soundUrl);
  });
  loadingBytesBySoundUrl.set(soundUrl, loading);
  return loading;
}

async function soundBytesInTime(soundUrl: string): Promise<ArrayBuffer | null> {
  const keptBytes = keptBytesBySoundUrl.get(soundUrl);
  if (keptBytes) return keptBytes;
  const stopWaiting = new Promise<null>((resolve) => setTimeout(() => resolve(null), SOUND_WAIT_MS));
  const soundBytes = await Promise.race([loadSoundBytes(soundUrl), stopWaiting]);
  if (!soundBytes) loadingBytesBySoundUrl.delete(soundUrl);
  return soundBytes;
}

async function playSoundFile({ soundUrl, gain }: SoundFile): Promise<boolean> {
  const encodedSound = await soundBytesInTime(soundUrl);
  if (!encodedSound) return false;
  const audioContext = openAlertAudioContext();
  try {
    const decodedSound = await audioContext.decodeAudioData(encodedSound.slice(0));
    const volume = audioContext.createGain();
    volume.gain.value = gain;
    volume.connect(audioContext.destination);
    const source = audioContext.createBufferSource();
    source.buffer = decodedSound;
    source.connect(volume);
    source.start();
    closeAfterSeconds(audioContext, decodedSound.duration);
    return true;
  } catch {
    keptBytesBySoundUrl.delete(soundUrl);
    audioContext.close().catch(() => {});
    return false;
  }
}

const NYAN_NOTES = [
  659.25, 830.61, 987.77, 1108.73, 987.77, 830.61, 739.99, 659.25,
  739.99, 830.61, 987.77, 1108.73, 987.77, 830.61,
];

export function playNyanJingle() {
  try {
    const ctx = new AudioContext();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    if (ctx.state === 'suspended') {
      ctx.close().catch(() => {});
      return;
    }

    const master = ctx.createGain();
    master.gain.value = 0.05;
    master.connect(ctx.destination);

    const noteLen = 0.125;
    const now = ctx.currentTime;

    for (let i = 0; i < NYAN_NOTES.length; i++) {
      const start = now + i * noteLen;
      const osc = ctx.createOscillator();
      const noteGain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.value = NYAN_NOTES[i];
      noteGain.gain.setValueAtTime(0.001, start);
      noteGain.gain.exponentialRampToValueAtTime(1, start + 0.01);
      noteGain.gain.exponentialRampToValueAtTime(0.001, start + noteLen * 0.9);
      osc.connect(noteGain);
      noteGain.connect(master);
      osc.start(start);
      osc.stop(start + noteLen);
    }

    const end = now + NYAN_NOTES.length * noteLen;
    master.gain.setValueAtTime(0.05, end - 0.05);
    master.gain.exponentialRampToValueAtTime(0.001, end);

    setTimeout(() => ctx.close().catch(() => {}), (end - now + 0.1) * 1000);
  } catch {
  }
}

function soundFileOf(soundId: string, news: AlertNews): SoundFile | null {
  const customFileName = customSoundFileName(soundId);
  if (customFileName) return { soundUrl: customSoundUrl(customFileName), gain: CUSTOM_SOUND_VOLUME };
  const takeUrl = TAKE_URLS_BY_SOUND_ID[soundId]?.[news];
  return takeUrl ? { soundUrl: takeUrl, gain: TAKE_VOLUME } : null;
}

function playTonesInstead(soundId: string) {
  try {
    playTones(soundId);
  } catch {
  }
}

export function keepAlertSound(soundId: string): void {
  const resolvedSoundId = resolveSoundId(soundId);
  for (const news of ALERT_NEWS) {
    const soundFile = soundFileOf(resolvedSoundId, news);
    if (soundFile && !keptBytesBySoundUrl.has(soundFile.soundUrl)) void loadSoundBytes(soundFile.soundUrl);
  }
}

export function playAlertSound(soundId: string, news: AlertNews) {
  try {
    const resolvedSoundId = resolveSoundId(soundId);
    const soundFile = soundFileOf(resolvedSoundId, news);
    if (!soundFile) {
      playTones(resolvedSoundId);
      return;
    }
    keepAlertSound(resolvedSoundId);
    void playSoundFile(soundFile).then((wasPlayed) => {
      if (!wasPlayed) playTonesInstead(resolvedSoundId);
    });
  } catch {
  }
}
